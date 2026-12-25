"""Base de conocimiento (RAG): documentación, repositorios y notas con búsqueda híbrida.

Cada fuente se fragmenta y se indexa dos veces: con FTS5 (BM25, palabras exactas como
nombres de funciones) y con embeddings de Ollama (similitud de significado). La búsqueda
combina ambas listas con Reciprocal Rank Fusion.

Cada fuente tiene un origen: ``local`` (documentación y repos), ``user`` (notas escritas
por una persona) o ``claude`` (notas que guardó Claude desde Astra). El conocimiento de
Claude se puede consultar pero nunca se usa para generar datos de entrenamiento.
"""
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from html.parser import HTMLParser
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urldefrag, urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from . import InputError
from .examples import check_text

ORIGINS = ("local", "user", "claude")
KINDS = ("git", "web", "note")
EMBED_MODEL = os.getenv("ASTRA_EMBED_MODEL", "nomic-embed-text")
CHUNK_CHARS = 1400
MAX_FILE_BYTES = 256 * 1024
MAX_CHUNKS = int(os.getenv("ASTRA_KNOWLEDGE_MAX_CHUNKS", "30000"))
MAX_PAGES = int(os.getenv("ASTRA_WEB_MAX_PAGES", "300"))
DOC_EXT = {".md", ".mdx", ".rst", ".txt", ".adoc", ".sgml", ".markdown"}
CODE_EXT = {".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".sql", ".prisma", ".go", ".java",
            ".cs", ".php", ".rb", ".rs", ".vue", ".svelte", ".kt", ".swift", ".dart", ".c", ".h",
            ".cpp", ".hpp", ".sh", ".toml", ".yml", ".yaml", ".graphql"}
SKIP_DIRS = {".git", "node_modules", "dist", "build", "out", "vendor", "__pycache__", ".venv", "venv",
             ".next", ".nuxt", "coverage", "target", ".idea", ".vscode", "migrations", "static", "public"}
SKIP_FILES = re.compile(r"(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|\.min\.(?:js|css)|\.map)$")

# Documentación oficial en sus repositorios: se clona solo la carpeta de documentación.
PRESETS = {
    "django": ("Django", "https://github.com/django/django.git", "docs"),
    "fastapi": ("FastAPI", "https://github.com/fastapi/fastapi.git", "docs/en/docs"),
    "flask": ("Flask", "https://github.com/pallets/flask.git", "docs"),
    "sqlalchemy": ("SQLAlchemy", "https://github.com/sqlalchemy/sqlalchemy.git", "doc/build"),
    "pydantic": ("Pydantic", "https://github.com/pydantic/pydantic.git", "docs"),
    "express": ("Express", "https://github.com/expressjs/expressjs.com.git", "en"),
    "node": ("Node.js API", "https://github.com/nodejs/node.git", "doc/api"),
    "react": ("React", "https://github.com/reactjs/react.dev.git", "src/content"),
    "nextjs": ("Next.js", "https://github.com/vercel/next.js.git", "docs"),
    "typescript": ("TypeScript", "https://github.com/microsoft/TypeScript-Website.git",
                   "packages/documentation/copy/en"),
    "prisma": ("Prisma", "https://github.com/prisma/docs.git", "content"),
    "postgresql": ("PostgreSQL", "https://github.com/postgres/postgres.git", "doc/src/sgml"),
}


def now():
    return datetime.now(timezone.utc).isoformat()


# ---------------------------------------------------------------- fragmentación

_HEADING = re.compile(r"^(#{1,6})\s+(.+?)\s*#*$")
_RST_UNDERLINE = re.compile(r"^([=\-~^\"'`#*+])\1{2,}\s*$")


def _pack(title, paragraphs):
    chunk, size = [], 0
    for paragraph in paragraphs:
        paragraph = paragraph.strip()
        if not paragraph:
            continue
        while len(paragraph) > CHUNK_CHARS:
            cut = paragraph.rfind("\n", 0, CHUNK_CHARS)
            cut = cut if cut > CHUNK_CHARS // 2 else CHUNK_CHARS
            if chunk:
                yield title, "\n\n".join(chunk)
                chunk, size = [], 0
            yield title, paragraph[:cut]
            paragraph = paragraph[cut:].strip()
        if size + len(paragraph) > CHUNK_CHARS and chunk:
            yield title, "\n\n".join(chunk)
            chunk, size = [], 0
        chunk.append(paragraph)
        size += len(paragraph) + 2
    if chunk:
        yield title, "\n\n".join(chunk)


def chunk_document(text, name):
    """Divide Markdown, reStructuredText o texto por secciones; el título lleva la ruta de encabezados."""
    lines = text.replace("\r\n", "\n").split("\n")
    trail, sections, body = [], [], []

    def flush():
        if any(line.strip() for line in body):
            sections.append((" › ".join([name, *trail]), "\n".join(body)))
        body.clear()

    in_fence = False
    for i, line in enumerate(lines):
        if line.lstrip().startswith(("```", "~~~")):
            in_fence = not in_fence
        heading = None if in_fence else _HEADING.match(line)
        if heading:
            flush()
            level = len(heading.group(1))
            del trail[level - 1:]
            trail.append(heading.group(2).strip())
            continue
        nxt = lines[i + 1] if i + 1 < len(lines) else ""
        if not in_fence and line.strip() and _RST_UNDERLINE.match(nxt) and len(nxt.strip()) >= len(line.strip()):
            flush()
            trail[:] = trail[:1] + [line.strip()] if trail else [line.strip()]
            continue
        if not in_fence and _RST_UNDERLINE.match(line) and body == [] and trail:
            continue
        body.append(line)
    flush()
    for title, section in sections:
        yield from _pack(title, re.split(r"\n\s*\n", section))


def chunk_code(text, name, window=60, overlap=10):
    lines = text.replace("\r\n", "\n").split("\n")
    step = window - overlap
    for start in range(0, max(1, len(lines) - overlap), step):
        part = "\n".join(lines[start:start + window]).strip()
        if part:
            yield f"{name}:{start + 1}", part[:CHUNK_CHARS * 2]


# ---------------------------------------------------------------- embeddings

class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def _ollama_url():
    url = os.getenv("ASTRA_OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/")
    if not re.fullmatch(r"http://(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}", url):
        raise InputError("ASTRA_OLLAMA_URL debe apuntar a Ollama local por HTTP con puerto.")
    return url


def embed(texts, kind):
    """Vectores normalizados. ``kind`` es "document" o "query" (prefijos de nomic-embed-text)."""
    import numpy as np
    prefix = "search_document: " if kind == "document" else "search_query: "
    payload = {"model": EMBED_MODEL, "input": [prefix + t[:4000] for t in texts], "keep_alive": "10m"}
    request = Request(_ollama_url() + "/api/embed", json.dumps(payload).encode(),
                      {"Content-Type": "application/json"})
    try:
        with build_opener(ProxyHandler({}), _NoRedirect()).open(request, timeout=300) as response:
            data = json.loads(response.read(64 * 1024 * 1024))
    except HTTPError as error:
        raise InputError(f"Ollama devolvió HTTP {error.code} al calcular embeddings. "
                         f"¿Descargaste {EMBED_MODEL}? (ollama pull {EMBED_MODEL})") from None
    except (OSError, ValueError):
        raise InputError("No se pudo conectar con Ollama para calcular embeddings.") from None
    vectors = np.asarray(data.get("embeddings") or [], dtype=np.float32)
    if vectors.ndim != 2 or len(vectors) != len(texts):
        raise InputError("Ollama no devolvió embeddings válidos.")
    norms = np.linalg.norm(vectors, axis=1, keepdims=True)
    return vectors / np.where(norms == 0, 1, norms)


# ---------------------------------------------------------------- descarga de fuentes

def _public_host(host):
    """Evita que una fuente apunte a servicios internos (127.0.0.1:7860, Ollama, la red local…)."""
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        raise InputError(f"No se pudo resolver {host}.") from None
    for info in infos:
        address = ipaddress.ip_address(info[4][0])
        if not address.is_global:
            raise InputError("Solo se permiten direcciones públicas de internet.")


def check_url(url, git=False):
    if not isinstance(url, str) or len(url) > 500:
        raise InputError("URL no válida.")
    parts = urlsplit(url.strip())
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        raise InputError("Usa una URL https:// sin usuario ni contraseña.")
    if git and not re.fullmatch(r"[\w.~/-]+", parts.path or ""):
        raise InputError("Ruta de repositorio no válida.")
    _public_host(parts.hostname)
    return url.strip()


def _git_env(url):
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": tempfile.gettempdir(),
           "GIT_TERMINAL_PROMPT": "0", "GIT_CONFIG_NOSYSTEM": "1"}
    token = os.getenv("ASTRA_GITHUB_TOKEN", "").strip()
    if token and urlsplit(url).hostname == "github.com":
        import base64
        basic = base64.b64encode(f"x-access-token:{token}".encode()).decode()
        # Por variables de entorno: no aparece en la lista de procesos.
        env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="http.https://github.com/.extraheader",
                   GIT_CONFIG_VALUE_0=f"Authorization: Basic {basic}")
    return env


def _git(args, cwd, url):
    result = subprocess.run(["git", *args], cwd=cwd, env=_git_env(url), capture_output=True,
                            text=True, timeout=900)
    if result.returncode != 0:
        detail = (result.stderr or "").strip().splitlines()[-1:] or ["error desconocido"]
        detail = re.sub(r"https://\S+", "<url>", detail[0])[:200]
        raise InputError(f"git falló: {detail}")


def walk_files(root):
    """Archivos de documentación y código, sin dependencias ni compilados."""
    count = 0
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not d.startswith("."))
        for filename in sorted(filenames):
            path = Path(dirpath) / filename
            ext = path.suffix.lower()
            if (ext not in DOC_EXT and ext not in CODE_EXT) or SKIP_FILES.search(filename):
                continue
            try:
                if path.is_symlink() or path.stat().st_size > MAX_FILE_BYTES:
                    continue
                text = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            count += 1
            if count > 20000:
                return
            yield path.relative_to(root).as_posix(), ext, text


class _TextExtractor(HTMLParser):
    SKIP = {"script", "style", "nav", "header", "footer", "aside", "noscript", "svg", "form"}
    BLOCK = {"p", "div", "section", "article", "li", "tr", "br", "pre", "table", "ul", "ol", "dd", "dt"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.links, self.title, self.skip, self._in_title = [], [], "", 0, False

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skip += 1
        if tag == "title":
            self._in_title = True
        if tag == "a":
            href = dict(attrs).get("href")
            if href:
                self.links.append(href)
        if tag in ("h1", "h2", "h3", "h4") and not self.skip:
            self.parts.append("\n\n" + "#" * int(tag[1]) + " ")
        elif tag in self.BLOCK:
            self.parts.append("\n\n" if tag in ("p", "pre", "section", "article") else "\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP and self.skip:
            self.skip -= 1
        if tag == "title":
            self._in_title = False
        if tag in ("h1", "h2", "h3", "h4"):
            self.parts.append("\n\n")

    def handle_data(self, data):
        if self._in_title:
            self.title += data
        elif not self.skip:
            self.parts.append(data)


def _fetch(url):
    check_url(url)
    request = Request(url, headers={"User-Agent": "AstraConocimiento/1 (+indexador de documentación)"})
    try:
        with build_opener(ProxyHandler({}), _NoRedirect()).open(request, timeout=30) as response:
            kind = response.headers.get_content_type()
            if kind not in ("text/html", "text/plain", "text/markdown"):
                return None, kind
            charset = response.headers.get_content_charset() or "utf-8"
            return response.read(2 * 1024 * 1024).decode(charset, "replace"), kind
    except (HTTPError, URLError, OSError, ValueError):
        return None, None


def crawl(start, report, max_pages=MAX_PAGES):
    """Recorre páginas del mismo sitio dentro de la ruta inicial. Devuelve (ruta, título, texto)."""
    start = check_url(start)
    base = urlsplit(start)
    prefix = base.path.rsplit("/", 1)[0] + "/"
    queue, seen, pages = [start], {start}, []
    while queue and len(pages) < max_pages:
        url = queue.pop(0)
        body, kind = _fetch(url)
        time.sleep(0.2)
        if body is None:
            continue
        if kind != "text/html":
            pages.append((urlsplit(url).path, url, body))
            continue
        parser = _TextExtractor()
        parser.feed(body)
        text = re.sub(r"[ \t]+", " ", "".join(parser.parts))
        text = re.sub(r"\n\s*\n\s*\n+", "\n\n", text).strip()
        if len(text) > 200:
            pages.append((urlsplit(url).path, parser.title.strip() or url, text))
        for href in parser.links:
            link = urldefrag(urljoin(url, href))[0]
            parts = urlsplit(link)
            if (parts.scheme == "https" and parts.hostname == base.hostname and parts.path.startswith(prefix)
                    and link not in seen and not re.search(r"\.(?:png|jpe?g|gif|svg|pdf|zip|css|js)$", parts.path, re.I)):
                seen.add(link)
                queue.append(link)
        report(f"Descargando páginas · {len(pages)}")
    return pages


# ---------------------------------------------------------------- almacén

class Knowledge:
    def __init__(self, root: Path):
        self.root = root
        self.path = root / "knowledge.sqlite3"
        self._cache = None
        self._version = 0
        self._lock = threading.Lock()
        with self.transaction() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS sources (
                  id TEXT PRIMARY KEY, created TEXT, updated TEXT, kind TEXT, name TEXT, url TEXT,
                  subpath TEXT, origin TEXT, status TEXT, stage TEXT, error TEXT, chunks INTEGER DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS chunks (
                  id INTEGER PRIMARY KEY, source TEXT, path TEXT, title TEXT, text TEXT, vector BLOB
                );
                CREATE INDEX IF NOT EXISTS chunk_source ON chunks(source);
                CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
                  title, text, content='chunks', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
                );
                CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
                  INSERT INTO chunks_fts(rowid, title, text) VALUES (new.id, new.title, new.text);
                END;
                CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
                  INSERT INTO chunks_fts(chunks_fts, rowid, title, text) VALUES ('delete', old.id, old.title, old.text);
                END;
            """)
            db.execute("UPDATE sources SET status='failed', error=? WHERE status='running'",
                       ("El servicio se reinició durante la indexación. Vuelve a actualizarla.",))

    @contextmanager
    def transaction(self):
        with closing(sqlite3.connect(self.path, timeout=30)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("BEGIN IMMEDIATE")
            yield db

    # -- fuentes

    def status(self):
        with self.transaction() as db:
            sources = [dict(r) for r in db.execute(
                "SELECT id,created,updated,kind,name,url,subpath,origin,status,stage,error,chunks "
                "FROM sources ORDER BY rowid DESC")]
            total = db.execute("SELECT count(*) FROM chunks").fetchone()[0]
        presets = [{"id": key, "name": name} for key, (name, _, _) in PRESETS.items()]
        return {"sources": sources, "chunks": total, "presets": presets, "embedModel": EMBED_MODEL,
                "githubToken": bool(os.getenv("ASTRA_GITHUB_TOKEN", "").strip())}

    def add_source(self, body):
        kind = body.get("kind")
        if kind == "preset":
            preset = PRESETS.get(body.get("preset"))
            if not preset:
                raise InputError("Documentación no disponible en la lista.")
            name, url, subpath = preset
            kind = "git"
        elif kind == "git":
            url = check_url(body.get("url"), git=True)
            subpath = (body.get("subpath") or "").strip().strip("/")
            if subpath and not re.fullmatch(r"[\w.-]+(?:/[\w.-]+)*", subpath) or ".." in subpath.split("/"):
                raise InputError("Carpeta no válida dentro del repositorio.")
            name = (body.get("name") or "").strip() or urlsplit(url).path.strip("/").removesuffix(".git")
        elif kind == "web":
            url = check_url(body.get("url"))
            subpath = ""
            name = (body.get("name") or "").strip() or urlsplit(url).hostname
        elif kind == "note":
            return self.add_note(body.get("name"), body.get("text"), "user")
        else:
            raise InputError("Tipo de fuente no válido.")
        if len(name) > 120:
            raise InputError("Nombre demasiado largo.")
        with self.transaction() as db:
            if db.execute("SELECT 1 FROM sources WHERE url=? AND coalesce(subpath,'')=?", (url, subpath)).fetchone():
                raise InputError("Esa fuente ya está en la base de conocimiento.")
            key = secrets.token_hex(8)
            db.execute("""INSERT INTO sources (id,created,updated,kind,name,url,subpath,origin,status,stage)
                VALUES (?,?,?,?,?,?,?,'local','queued','En cola')""", (key, now(), now(), kind, name, url, subpath))
        return key

    def add_note(self, title, text, origin):
        if origin not in ORIGINS:
            raise InputError("Origen no válido.")
        if not isinstance(title, str) or not title.strip() or len(title) > 160:
            raise InputError("La nota necesita un título de hasta 160 caracteres.")
        check_text(text)
        if len(text) > 20000:
            raise InputError("La nota admite hasta 20 000 caracteres.")
        title, text = title.strip(), text.strip()
        pieces = list(chunk_document(text, title)) or [(title, text)]
        vectors = self._try_embed([f"{t}\n{x}" for t, x in pieces])
        key = secrets.token_hex(8)
        with self.transaction() as db:
            db.execute("""INSERT INTO sources (id,created,updated,kind,name,url,subpath,origin,status,stage,chunks)
                VALUES (?,?,?,'note',?,NULL,'',?,'ready','Listo',?)""", (key, now(), now(), title, origin, len(pieces)))
            self._insert(db, key, [("nota", t, x) for t, x in pieces], vectors)
        return key

    def remove(self, key):
        with self.transaction() as db:
            row = db.execute("SELECT status FROM sources WHERE id=?", (key,)).fetchone()
            if not row:
                raise InputError("Fuente inexistente.")
            if row["status"] == "running":
                raise InputError("Espera a que termine la indexación.")
            db.execute("DELETE FROM chunks WHERE source=?", (key,))
            db.execute("DELETE FROM sources WHERE id=?", (key,))
        self._invalidate()

    def refresh(self, key):
        with self.transaction() as db:
            row = db.execute("SELECT kind,status FROM sources WHERE id=?", (key,)).fetchone()
            if not row or row["kind"] == "note":
                raise InputError("Solo se pueden actualizar repositorios y sitios web.")
            if row["status"] in ("queued", "running"):
                raise InputError("La fuente ya está en cola.")
            db.execute("UPDATE sources SET status='queued',stage='En cola',error=NULL WHERE id=?", (key,))

    # -- indexación (la ejecuta el hilo de trabajo, de una en una)

    def next_job(self):
        with self.transaction() as db:
            row = db.execute("SELECT * FROM sources WHERE status='queued' ORDER BY rowid LIMIT 1").fetchone()
            if row:
                db.execute("UPDATE sources SET status='running',stage='Preparando' WHERE id=?", (row["id"],))
            return dict(row) if row else None

    def index(self, source):
        key = source["id"]

        def report(stage):
            with self.transaction() as db:
                db.execute("UPDATE sources SET stage=? WHERE id=?", (stage, key))

        try:
            pieces = self._collect(source, report)
            if not pieces:
                raise InputError("No se encontraron documentos ni código para indexar.")
            if len(pieces) > MAX_CHUNKS:
                raise InputError(f"Demasiados fragmentos ({len(pieces)}). Elige una carpeta más concreta.")
            vectors = []
            for start in range(0, len(pieces), 32):
                batch = pieces[start:start + 32]
                vectors.extend(embed([f"{title}\n{text}" for _, title, text in batch], "document"))
                report(f"Calculando embeddings · {min(start + 32, len(pieces))}/{len(pieces)}")
            with self.transaction() as db:
                db.execute("DELETE FROM chunks WHERE source=?", (key,))
                self._insert(db, key, pieces, vectors)
                db.execute("UPDATE sources SET status='ready',stage='Listo',error=NULL,chunks=?,updated=? WHERE id=?",
                           (len(pieces), now(), key))
        except Exception as exc:
            message = str(exc)[:240] if isinstance(exc, InputError) else "No se pudo indexar la fuente."
            if not isinstance(exc, InputError):
                print(f"Indexación {key} fallida ({type(exc).__name__})", flush=True)
            with self.transaction() as db:
                db.execute("UPDATE sources SET status='failed',stage=NULL,error=? WHERE id=?", (message, key))
        self._invalidate()

    def _collect(self, source, report):
        pieces = []
        if source["kind"] == "git":
            work = Path(tempfile.mkdtemp(prefix="git-", dir=self.root))
            try:
                url = source["url"]
                report("Clonando repositorio")
                args = ["clone", "--depth", "1", "--filter=blob:none", "--no-tags", "--single-branch"]
                if source["subpath"]:
                    args.append("--sparse")
                _git([*args, "--", url, "repo"], work, url)
                repo = work / "repo"
                if source["subpath"]:
                    _git(["sparse-checkout", "set", "--", source["subpath"]], repo, url)
                target = repo / source["subpath"] if source["subpath"] else repo
                if not target.is_dir():
                    raise InputError("La carpeta indicada no existe en el repositorio.")
                report("Fragmentando archivos")
                for rel, ext, text in walk_files(target):
                    name = f"{source['name']} › {rel}"
                    chunks = chunk_document(text, name) if ext in DOC_EXT else chunk_code(text, rel)
                    pieces.extend((rel, title, body) for title, body in chunks)
            finally:
                shutil.rmtree(work, ignore_errors=True)
        elif source["kind"] == "web":
            for path, title, text in crawl(source["url"], report):
                pieces.extend((path, t, body) for t, body in chunk_document(text, title))
        return [(p, t[:300], b) for p, t, b in pieces if len(b.strip()) > 40]

    def _try_embed(self, texts):
        try:
            return embed(texts, "document")
        except InputError:
            return [None] * len(texts)

    def _insert(self, db, key, pieces, vectors):
        for (path, title, text), vector in zip(pieces, vectors):
            blob = None if vector is None else vector.astype("float32").tobytes()
            db.execute("INSERT INTO chunks (source,path,title,text,vector) VALUES (?,?,?,?,?)",
                       (key, path, title, text, blob))
        self._invalidate()

    # -- búsqueda

    def _invalidate(self):
        with self._lock:
            self._version += 1
            self._cache = None

    def _matrix(self):
        import numpy as np
        with self._lock:
            if self._cache is not None:
                return self._cache
            version = self._version
        with closing(sqlite3.connect(self.path, timeout=30)) as db:
            rows = db.execute("SELECT id, vector FROM chunks WHERE vector IS NOT NULL").fetchall()
        ids = np.array([r[0] for r in rows], dtype=np.int64)
        matrix = np.stack([np.frombuffer(r[1], dtype=np.float32) for r in rows]) if rows else None
        with self._lock:
            if version == self._version:
                self._cache = (ids, matrix)
        return ids, matrix

    def search(self, query, k=6, exclude_origins=()):
        if not isinstance(query, str) or not query.strip():
            raise InputError("Escribe qué buscar.")
        query = query.strip()[:1000]
        k = max(1, min(int(k), 20))
        allowed = [o for o in ORIGINS if o not in exclude_origins]
        ranked = {}
        # BM25: palabras exactas (nombres de funciones, opciones, errores).
        words = re.findall(r"\w{2,}", query.lower())[:24]
        if words:
            match = " OR ".join(f'"{w}"' for w in words)
            with closing(sqlite3.connect(self.path, timeout=30)) as db:
                rows = db.execute(f"""SELECT f.rowid FROM chunks_fts f JOIN chunks c ON c.id=f.rowid
                    JOIN sources s ON s.id=c.source WHERE chunks_fts MATCH ? AND s.origin IN
                    ({','.join('?' * len(allowed))}) ORDER BY bm25(chunks_fts) LIMIT 60""",
                                  (match, *allowed)).fetchall()
            for rank, (rowid,) in enumerate(rows):
                ranked[rowid] = ranked.get(rowid, 0) + 1 / (60 + rank)
        # Embeddings: significado parecido aunque cambien las palabras.
        try:
            ids, matrix = self._matrix()
            if matrix is not None:
                scores = matrix @ embed([query], "query")[0]
                for rank, index in enumerate(scores.argsort()[::-1][:60]):
                    rowid = int(ids[index])
                    ranked[rowid] = ranked.get(rowid, 0) + 1 / (60 + rank)
        except InputError:
            pass  # Sin Ollama: solo BM25.
        best = sorted(ranked.items(), key=lambda item: -item[1])[:k * 3]
        if not best:
            return []
        with closing(sqlite3.connect(self.path, timeout=30)) as db:
            db.row_factory = sqlite3.Row
            rows = {r["id"]: dict(r) for r in db.execute(
                f"""SELECT c.id,c.path,c.title,c.text,s.name,s.origin,s.kind,s.url FROM chunks c
                JOIN sources s ON s.id=c.source WHERE c.id IN ({','.join('?' * len(best))})""",
                [rowid for rowid, _ in best])}
        results = []
        for rowid, score in best:
            row = rows.get(rowid)
            if row and row["origin"] in allowed:
                row["score"] = round(score, 5)
                del row["id"]
                results.append(row)
            if len(results) == k:
                break
        return results


def context_block(results, limit=1500):
    """Texto para incluir en un prompt."""
    blocks = []
    for item in results:
        blocks.append(f"[{item['name']} · {item['title']}]\n{item['text'][:limit]}")
    return "\n\n---\n\n".join(blocks)
