"""Generación y revisión de muestras de diseño HTML sin recursos remotos."""

from http.client import HTTPException
import json
import os
from pathlib import Path
import re
from urllib.error import HTTPError
from urllib.parse import unquote
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from . import InputError

SYSTEM = """Crea un documento HTML5 completo y breve (menos de 1000 tokens) para el encargo.
Responde únicamente con el HTML desde <!doctype html> hasta </html>. Incluye title,
meta viewport y CSS en style. Cuida diseño, jerarquía, contraste y adaptación a 390 y
1440 px. No uses scripts, formularios, recursos externos ni url() en CSS. Solo puedes
usar enlaces internos a id existentes (#nombre), sin enlaces vacíos. Usa formas SVG
simples en línea o gradientes CSS para ilustraciones. Evita datos o testimonios inventados."""
_SECRET = re.compile(
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|astra_|xox[baprs]-)[\w-]{12,}"
    r"|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:authorization:\s*basic|bearer)\s+[\w.~/+-]{8,}"
    r"|\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]{8,}|\bAIza[\w-]{35}"
    r"|\b(?:[\w-]*api[_-]?key|password|passwd|contraseña|[\w-]*token|[\w-]*secret)"
    r"""['"]?\s*[:=]\s*['"]?[^\s'"<>{}]{4,}|://[^/\s:@]+:[^/\s@]+@""",
    re.IGNORECASE,
)


# En ejemplos de código se aceptan credenciales que son evidentemente de prueba.
_PLACEHOLDER = re.compile(r"test|prueba|fake|falso|ejemplo|example|dummy|mock|invalid|valid|secreto-de|xxx", re.I)


_KNOWN_PREFIX = re.compile(r"-----BEGIN|\b(?:sk-|gh[pousr]_|github_pat_|astra_|xox[baprs]-|AKIA|ASIA|eyJ|AIza)")
_WORDY = re.compile(r"(?:[A-Za-z]{1,14}|\d{1,6})(?:[-_.](?:[A-Za-z]{1,14}|\d{1,6}))*")


def _fake_value(found):
    """Valores de prueba en código: palabras y números cortos ("admin-token-456"), no cadenas aleatorias."""
    if _KNOWN_PREFIX.search(found):
        return False
    if _PLACEHOLDER.search(found):
        return True
    value = re.split(r"[:=]|\s", found.strip())[-1].strip("'\"")
    return bool(_WORDY.fullmatch(value))


def check_text(text: str, allow_placeholders: bool = False) -> None:
    if not isinstance(text, str) or not text.strip():
        raise InputError("Falta texto para el ejemplo.")
    if "\x00" in text or re.search(r"[\ud800-\udfff]", text):
        raise InputError("El ejemplo contiene caracteres inválidos.")
    if "<|im_start|>" in text or "<|im_end|>" in text:
        raise InputError("Retira los delimitadores de conversación del modelo.")
    for match in _SECRET.finditer(text):
        found = match.group(0)
        if allow_placeholders and _fake_value(found):
            continue
        # En código, "token = header.split(" es una expresión, no un secreto: solo cuentan los literales.
        if (allow_placeholders and not found.startswith("://") and not re.search(r"['\"]", found)
                and re.search(r"[:=]\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*[.(\[]", found)):
            continue
        raise InputError("Posible credencial en el ejemplo. Retírala antes de continuar.")


def providers() -> dict[str, str]:
    result = {"ollama": os.getenv("ASTRA_OLLAMA_MODEL", "qwen3-coder:30b")}
    if os.getenv("ASTRA_ALLOW_CLAUDE_TRAINING") == "1" and os.getenv("ASTRA_ANTHROPIC_API_KEY", "").strip():
        result["claude"] = os.getenv("ASTRA_CLAUDE_MODEL", "claude-sonnet-5-5")
    return result


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def _post(url, payload, headers=None):
    # Nunca reenviar claves o prompts a un proxy o a un destino de redirección.
    request = Request(url, json.dumps(payload).encode(),
                      {"Content-Type": "application/json", **(headers or {})})
    try:
        with build_opener(ProxyHandler({}), _NoRedirect()).open(request, timeout=300) as response:
            data = json.loads(response.read(4 * 1024 * 1024))
        if isinstance(data, dict) and not data.get("error"):
            return data
    except HTTPError as error:
        raise InputError(f"El proveedor devolvió HTTP {error.code}. Revisa el modelo y acceso.") from None
    except (OSError, HTTPException, ValueError, RecursionError):
        pass
    raise InputError("No se obtuvo una respuesta válida del proveedor.")


def unload_ollama():
    """Descarga de la GPU los modelos que Ollama tenga cargados (por ejemplo, el del chat de Astra).

    Así el entrenamiento dispone de toda la memoria de la tarjeta.
    """
    url = os.getenv("ASTRA_OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/")
    if not re.fullmatch(r"http://(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}", url):
        return
    try:
        request = Request(url + "/api/ps")
        with build_opener(ProxyHandler({}), _NoRedirect()).open(request, timeout=10) as response:
            running = json.loads(response.read(1024 * 1024)).get("models") or []
    except (OSError, HTTPException, ValueError):
        return
    for model in running:
        name = model.get("name") if isinstance(model, dict) else None
        if not isinstance(name, str):
            continue
        try:
            _post(url + "/api/generate", {"model": name, "keep_alive": 0})
        except InputError:
            pass


def generate(prompt: str, provider: str, system: str = SYSTEM, max_tokens: int = 1400,
             num_ctx: int | None = None, html: bool = True, history: list | None = None) -> str:
    """``history``: turnos previos (respuesta anterior y el error) para que el modelo corrija."""
    check_text(prompt)
    if provider not in ("ollama", "claude") or provider not in providers():
        raise InputError("Proveedor no habilitado para generar ejemplos.")
    model = providers()[provider]
    messages = [{"role": "user", "content": prompt}, *(history or [])]
    if provider == "ollama":
        url = os.getenv("ASTRA_OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/")
        if not re.fullmatch(r"http://(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}", url):
            raise InputError("ASTRA_OLLAMA_URL debe apuntar a Ollama local por HTTP con puerto.")
        info = _post(url + "/api/show", {"model": model})
        if info.get("remote_host") or info.get("remote_model") or model.lower().endswith((":cloud", "-cloud")):
            raise InputError("Elige un modelo local de Ollama.")
        data = _post(url + "/api/chat", {
            "model": model, "stream": False, "keep_alive": 0,
            "messages": [{"role": "system", "content": system}, *messages],
            # El mismo contexto que el chat de Astra: si cambia, Ollama recarga todo el modelo.
            "options": {"num_ctx": num_ctx or int(os.getenv("ASTRA_OLLAMA_NUM_CTX", "24576")), "num_predict": max_tokens},
        })
        answer = data["message"].get("content") if isinstance(data.get("message"), dict) else None
    else:
        data = _post("https://api.anthropic.com/v1/messages",
                     {"model": model, "system": system, "messages": messages, "max_tokens": max_tokens + 200},
                     {"x-api-key": os.environ["ASTRA_ANTHROPIC_API_KEY"].strip(),
                      "anthropic-version": "2023-06-01"})
        blocks = data.get("content")
        answer = "".join(
            block["text"] for block in (blocks if isinstance(blocks, list) else [])
            if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str)
        )
    if not answer or not isinstance(answer, str):
        raise InputError("El proveedor no entregó una respuesta.")
    if data.get("done_reason") == "length" or data.get("stop_reason") == "max_tokens":
        raise InputError("Respuesta truncada. Pide una tarea más pequeña.")
    check_text(answer, allow_placeholders=not html)
    return strip_fences(answer) if html else answer.strip()


def strip_fences(answer):
    return re.sub(r"^```(?:html)?\s*|\s*```$", "", answer.strip(), flags=re.I).strip()


_TAGS = frozenset("""
    html head title meta style body header main nav footer article section aside address hgroup
    h1 h2 h3 h4 h5 h6 div span p a strong b em i small big s ins del sup sub u mark br hr wbr
    details summary figure figcaption img ul ol li dl dt dd blockquote q cite abbr time data
    pre code samp kbd var ruby rt rp bdi bdo table caption colgroup col thead tbody tfoot tr td th
    button label input textarea select option optgroup fieldset legend output meter progress
    svg g defs title desc path circle ellipse line rect polygon polyline text tspan linearGradient
    radialGradient stop clipPath mask
""".split())


def _check_css(css):
    import tinycss2
    pending = tinycss2.parse_component_value_list(css)
    while pending:
        token = pending.pop()
        if (token.type in ("error", "url")
                or getattr(token, "lower_name", "") in ("url", "image", "image-set", "-webkit-image-set", "src")
                or (token.type == "at-keyword" and token.lower_value in ("import", "font-face", "namespace"))):
            raise InputError("Usa CSS válido sin recursos externos, url(), @import ni @font-face.")
        pending.extend(getattr(token, "arguments", ()))
        pending.extend(getattr(token, "content", ()))


def _inspect(answer):
    import html5lib
    if not re.match(r"\s*<!doctype\s+html\s*>", answer, re.I) or not answer.rstrip().lower().endswith("</html>"):
        raise InputError("Se requiere un documento HTML5 completo desde <!doctype html> hasta </html>.")
    try:
        doc = html5lib.HTMLParser(strict=True, namespaceHTMLElements=False).parse(answer)
    except html5lib.html5parser.ParseError:
        raise InputError("HTML inválido. Verifica el anidamiento y las etiquetas de cierre.") from None
    if not doc.findtext("head/title", "").strip():
        raise InputError("Incluye un título en el documento.")
    if not any(m.get("name", "").lower() == "viewport"
               and re.search(r"width\s*=\s*device-width", m.get("content", ""), re.I)
               for m in doc.findall("head/meta")):
        raise InputError("Incluye meta viewport con width=device-width.")
    ids, links, images = set(), [], 0
    for element in doc.iter():
        if not isinstance(element.tag, str):  # Comentario
            continue
        tag = element.tag.removeprefix("{http://www.w3.org/2000/svg}")
        if tag not in _TAGS:
            raise InputError("Se permite HTML y SVG estático sin scripts, marcos ni recursos externos.")
        if tag == "style":
            _check_css(element.text or "")
        if tag == "img":
            images += 1
            if "alt" not in element.attrib or not re.fullmatch(
                    r"data:image/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*", element.get("src", ""), re.I):
                raise InputError("Las imágenes requieren alt y datos PNG, JPEG, GIF o WebP en base64.")
        if tag == "a":
            href = element.get("href", "")
            if not href.startswith("#") or not href[1:].strip():
                raise InputError("Cada enlace debe apuntar a una sección de esta página (#id).")
            links.append(unquote(href[1:]))
        if "id" in element.attrib:
            ident = element.get("id")
            if not ident or ident in ids:
                raise InputError("Hay un id vacío o repetido.")
            ids.add(ident)
        for key, value in element.attrib.items():
            key = key.rsplit("}", 1)[-1].lower()
            if (key.startswith("on") or key in ("srcset", "http-equiv", "ping", "background", "formaction",
                                                "action", "srcdoc", "poster", "nonce")
                    or (key == "src" and tag != "img") or (key == "href" and tag != "a")):
                raise InputError("Atributo no permitido en una muestra estática.")
            if key == "style" or (element.tag.startswith("{") and key in (
                    "fill", "stroke", "filter", "clip-path", "mask", "cursor", "marker")):
                _check_css(value)
    if not ids.issuperset(links):
        raise InputError("Algún enlace apunta a una sección que no existe.")
    return {"links": len(links), "images": images}


def _render(answer, summary):
    from playwright.sync_api import Error, sync_playwright

    # El documento recibe la política antes de que Chromium analice un solo byte.
    url = "https://preview.invalid/"
    policy = ("default-src 'none'; img-src data:; style-src 'unsafe-inline'; "
              "base-uri 'none'; form-action 'none'; sandbox")
    captures = {}
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(chromium_sandbox=True, timeout=20000, env={
                name: value for name, value in os.environ.items()
                if name.upper() in ("PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SYSTEMROOT", "LOCALAPPDATA",
                                    "USERPROFILE", "LANG", "WINDIR", "PROGRAMFILES", "LD_LIBRARY_PATH")
            })
            for name, width, height in [("desktop", 1440, 900), ("mobile", 390, 844)]:
                context = browser.new_context(
                    viewport={"width": width, "height": height}, is_mobile=name == "mobile",
                    java_script_enabled=False, offline=True, service_workers="block", accept_downloads=False,
                )
                context.set_default_timeout(10000)
                context.route("**/*", lambda route: route.abort())
                page = context.new_page()
                page.route(url, lambda route: route.fulfill(
                    body=answer, content_type="text/html; charset=utf-8",
                    headers={"Content-Security-Policy": policy}), times=1)
                page.goto(url)
                # Playwright evalúa esta expresión fija, no ejecuta scripts de la página.
                layout = page.evaluate("""() => ({
                    width: document.documentElement.scrollWidth,
                    height: document.documentElement.scrollHeight,
                    empty: !document.body.innerText.trim(),
                    broken: [...document.images].some(img => !img.complete || !img.naturalWidth)
                })""")
                if layout["broken"]:
                    raise InputError("Una imagen no se pudo mostrar.")
                if layout["empty"]:
                    raise InputError("El documento no tiene texto visible.")
                if layout["width"] > width + 1:
                    raise InputError(f"Desbordamiento horizontal a {width} px.")
                if layout["height"] > 6000:
                    raise InputError("El documento supera los 6000 px de altura. Divide la muestra.")
                summary[name] = {"width": width, "height": layout["height"]}
                captures[name] = page.screenshot(full_page=True, animations="disabled")
                context.close()
            browser.close()
    except Error:
        raise InputError("Falló la vista previa. Verifica Chromium, sus dependencias y el sandbox.") from None
    return captures


def validate(prompt: str, answer: str, output_dir: Path) -> dict:
    check_text(prompt)
    check_text(answer)
    if len(answer.encode()) > 128 * 1024:
        raise InputError("El HTML debe ocupar como máximo 128 KiB.")
    try:
        summary = _inspect(answer)
        captures = _render(answer, summary)
    except ImportError:
        raise InputError("Instala las dependencias de requirements-preview.txt.") from None
    output_dir.mkdir(parents=True, exist_ok=True)
    for name, content in captures.items():
        (output_dir / f"{name}.png").write_bytes(content)
    return summary
