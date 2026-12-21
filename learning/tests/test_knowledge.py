import hashlib
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from learning import InputError, knowledge, sandbox, tasks
from learning.pipeline import Pipeline
from learning.service import create_app

TOKEN = "test" * 10
HEADERS = {"Authorization": "Bearer " + TOKEN}


def fake_embed(texts, kind):
    """Vectores deterministas por bolsa de palabras: textos parecidos, vectores parecidos."""
    import numpy as np
    vectors = np.zeros((len(texts), 64), dtype=np.float32)
    for i, text in enumerate(texts):
        for word in text.lower().split():
            vectors[i, int(hashlib.md5(word.encode()).hexdigest(), 16) % 64] += 1
    norms = np.linalg.norm(vectors, axis=1, keepdims=True)
    return vectors / np.where(norms == 0, 1, norms)


SOLUTION = """<razonamiento>
Una función pura que suma enteros; se valida el tipo para rechazar textos.
</razonamiento>
<archivo ruta="suma.py">
def suma(a, b):
    if not isinstance(a, int) or not isinstance(b, int):
        raise TypeError("enteros")
    return a + b
</archivo>
<prueba ruta="test_suma.py">
import pytest
from suma import suma

def test_suma():
    assert suma(2, 3) == 5

def test_tipo():
    with pytest.raises(TypeError):
        suma("2", 3)
</prueba>"""

HAS_SANDBOX = shutil.which("bwrap") and (sandbox.toolchain() / "venv" / "bin" / "python").exists()


class Chunking(unittest.TestCase):
    def test_markdown_sections_keep_heading_trail_and_code_fences(self):
        text = "# Guía\nIntro\n\n## Rutas\nUsa `app.get`.\n```py\n# no es título\n```\n## Errores\nManeja 404."
        chunks = list(knowledge.chunk_document(text, "FastAPI"))
        titles = [title for title, _ in chunks]
        self.assertIn("FastAPI › Guía › Rutas", titles)
        self.assertIn("FastAPI › Guía › Errores", titles)
        self.assertTrue(any("# no es título" in body for _, body in chunks))

    def test_rst_and_long_paragraphs(self):
        text = "Consultas\n=========\n\n" + ("palabra " * 600)
        chunks = list(knowledge.chunk_document(text, "SQLAlchemy"))
        self.assertGreater(len(chunks), 1)
        self.assertTrue(all(len(body) <= knowledge.CHUNK_CHARS for _, body in chunks))
        self.assertEqual(chunks[0][0], "SQLAlchemy › Consultas")

    def test_code_windows_overlap(self):
        text = "\n".join(f"linea {i}" for i in range(130))
        chunks = list(knowledge.chunk_code(text, "app.py"))
        self.assertEqual([t for t, _ in chunks], ["app.py:1", "app.py:51", "app.py:101"])


class KnowledgeStore(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.enterContext(patch.object(knowledge, "embed", side_effect=fake_embed))
        self.kb = knowledge.Knowledge(Path(tmp.name))

    def test_hybrid_search_ranks_and_filters_claude(self):
        self.kb.add_note("Índices en PostgreSQL", "Un índice B-tree acelera búsquedas por igualdad y rango.", "user")
        self.kb.add_note("Express middleware", "app.use registra middleware que recibe req, res y next.", "local")
        self.kb.add_note("Consejo de Claude", "Usa índices parciales con WHERE para filas activas.", "claude")
        results = self.kb.search("cómo acelerar búsquedas con un índice", 3)
        self.assertEqual(results[0]["name"], "Índices en PostgreSQL")
        self.assertIn("claude", {r["origin"] for r in results})
        filtered = self.kb.search("índices parciales", 3, exclude_origins=("claude",))
        self.assertNotIn("claude", {r["origin"] for r in filtered})

    def test_exact_identifier_found_by_bm25(self):
        self.kb.add_note("Notas", "Configura pool_pre_ping=True en create_engine para reconexiones.", "user")
        self.kb.add_note("Otra", "Texto sin relación sobre CSS y colores.", "user")
        self.assertEqual(self.kb.search("pool_pre_ping", 1)[0]["name"], "Notas")

    def test_search_without_ollama_falls_back_to_bm25(self):
        self.kb.add_note("Notas", "Usa select_related para evitar consultas N+1 en Django.", "user")
        with patch.object(knowledge, "embed", side_effect=InputError("sin ollama")):
            self.assertEqual(self.kb.search("select_related", 1)[0]["name"], "Notas")

    def test_rejects_private_urls_secrets_and_duplicates(self):
        for url in ("http://example.com", "https://127.0.0.1/x", "https://usuario:clave@github.com/a/b",
                    "https://localhost:7860/"):
            with self.subTest(url=url), self.assertRaises(InputError):
                self.kb.add_source({"kind": "web", "url": url})
        with self.assertRaises(InputError):
            self.kb.add_note("Claves", "password = hunter2hunter2", "user")
        with self.assertRaises(InputError):
            self.kb.add_source({"kind": "git", "url": "https://github.com/a/b.git", "subpath": "../etc"})
        with patch.object(knowledge, "_public_host"):
            self.kb.add_source({"kind": "preset", "preset": "fastapi"})
            with self.assertRaises(InputError):
                self.kb.add_source({"kind": "preset", "preset": "fastapi"})

    def test_index_local_git_repository(self):
        repo = Path(self.kb.root) / "origen"
        (repo / "docs").mkdir(parents=True)
        (repo / "docs" / "rutas.md").write_text("# Rutas\nDefine rutas con APIRouter y dependencias.\n" * 3)
        (repo / "node_modules").mkdir()
        (repo / "node_modules" / "x.md").write_text("# No indexar\n" * 10)
        source = {"id": "a" * 16, "kind": "git", "url": "https://example.test/repo.git", "subpath": "docs",
                  "name": "Demo"}
        with self.kb.transaction() as db:
            db.execute("INSERT INTO sources (id,kind,name,url,subpath,origin,status) VALUES (?,?,?,?,?,'local','running')",
                       (source["id"], "git", "Demo", source["url"], "docs"))

        def clone(args, cwd, url):
            if args[0] == "clone":
                shutil.copytree(repo, Path(cwd) / "repo")

        with patch.object(knowledge, "_git", side_effect=clone):
            self.kb.index(source)
        status = self.kb.status()["sources"][0]
        self.assertEqual(status["status"], "ready", status["error"])
        self.assertGreater(status["chunks"], 0)
        self.assertEqual(self.kb.search("APIRouter", 1)[0]["path"], "rutas.md")


class CodeTasks(unittest.TestCase):
    def test_parse_render_roundtrip_and_errors(self):
        reasoning, files, tests = tasks.parse(SOLUTION)
        self.assertEqual([p for p, _ in files], ["suma.py"])
        self.assertEqual(tasks.parse(tasks.render(reasoning, files, tests))[1], files)
        fenced = SOLUTION.replace('<archivo ruta="suma.py">\n', '<archivo ruta="suma.py">\n```python\n') \
                         .replace("return a + b\n</archivo>", "return a + b\n```\n</archivo>")
        self.assertEqual(tasks.parse(fenced)[1], files)
        as_file = SOLUTION.replace('<prueba ruta="test_suma.py">', '<archivo ruta="test_suma.py">').replace("</prueba>", "</archivo>")
        self.assertEqual(tasks.parse(as_file)[2], tests)
        for broken, message in [
            ("Hola\n" + SOLUTION, "fuera de las etiquetas"),
            (SOLUTION.replace("prueba", "archivo").replace("test_suma.py", "verifica.py"), "prueba"),
            (SOLUTION.replace('ruta="suma.py"', 'ruta="../suma.py"'), "Ruta"),
            (SOLUTION.replace("Una función pura que suma enteros; se valida el tipo para rechazar textos.", ""),
             "razonamiento"),
        ]:
            with self.subTest(message=message), self.assertRaisesRegex(InputError, message):
                tasks.parse(broken)

    @unittest.skipUnless(HAS_SANDBOX, "Necesita bwrap y ASTRA_SANDBOX_DIR con la venv del sandbox")
    def test_validate_runs_tests_and_rejects_failures(self):
        checks, canonical = tasks.validate("python", SOLUTION)
        self.assertEqual(checks["passed"], 2)
        self.assertTrue(canonical.startswith("<razonamiento>"))
        with self.assertRaisesRegex(InputError, "no pasaron"):
            tasks.validate("python", SOLUTION.replace("return a + b", "return a - b"))


class CodeWorkflow(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.enterContext(patch.dict(os.environ, {"ASTRA_MIN_TRAIN": "1", "ASTRA_MIN_EVAL": "1"}))
        self.enterContext(patch.object(knowledge, "embed", side_effect=fake_embed))
        self.pipeline = Pipeline(Path(tmp.name))
        self.client = create_app(self.pipeline, TOKEN).test_client()

    def post(self, path, code=200, **params):
        result = self.client.post("/learning" + path, json=params, headers=HEADERS)
        self.assertEqual(result.status_code, code, result.data)
        return result.json

    def test_knowledge_api_and_generation_context_excludes_claude(self):
        self.post("/knowledge/notes", title="FastAPI TestClient", text="Usa TestClient(app) para probar rutas.",
                  origin="local")
        self.post("/knowledge/notes", title="Truco de Claude", text="TestClient con raise_server_exceptions.",
                  origin="claude")
        found = self.post("/knowledge/search", query="TestClient", k=5)["results"]
        self.assertEqual({r["origin"] for r in found}, {"local", "claude"})
        self.assertEqual(len(self.client.get("/learning/knowledge", headers=HEADERS).json["sources"]), 2)
        context, names = self.pipeline._context("probar rutas con TestClient")
        self.assertIn("FastAPI TestClient", names)
        self.assertNotIn("Truco de Claude", names)
        self.assertNotIn("raise_server_exceptions", context)

    @unittest.skipUnless(HAS_SANDBOX, "Necesita bwrap y ASTRA_SANDBOX_DIR con la venv del sandbox")
    def test_manual_code_example_is_tested_before_review(self):
        key, = self.post("/examples", 202, prompt="Suma de enteros con validación", provider="manual",
                         answer=SOLUTION, split="train", domain="python")["ids"]
        self.assertTrue(self.pipeline.process_one())
        item = self.pipeline.status()["examples"][0]
        self.assertEqual(item["status"], "pending", item["error"])
        self.assertEqual((item["domain"], item["checks"]["passed"]), ("python", 2))
        broken, = self.post("/examples", 202, prompt="Suma rota", provider="manual",
                            answer=SOLUTION.replace("return a + b", "return a - b"),
                            split="train", domain="python")["ids"]
        self.assertTrue(self.pipeline.process_one())
        failed = next(e for e in self.pipeline.status()["examples"] if e["id"] == broken)
        self.assertEqual(failed["status"], "failed")
        self.assertIn("no pasaron", failed["error"])


if __name__ == "__main__":
    unittest.main()
