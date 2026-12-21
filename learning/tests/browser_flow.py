"""Prueba de integración aislada. Ejecutar desde la raíz con python -m learning.tests.browser_flow."""
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import re
from pathlib import Path
import secrets
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from urllib.request import urlopen

from playwright.sync_api import sync_playwright, expect

HTML = """<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Estudio del Bosque</title><style>
body{margin:0;background:#19352a;color:#f0e7d3;font:18px Georgia}
main{padding:10vw}h1{font-size:clamp(38px,6vw,84px);font-weight:400;max-width:16ch}
p{font:12px system-ui;letter-spacing:.18em}a{color:inherit}
</style></head><body><main><p>MUEBLES DE EXTERIOR</p>
<h1>Un rincón de bosque en tu jardín.</h1><a href="#info">Ver materiales</a>
<section id="info"><h2>Madera y acabados</h2></section></main></body></html>"""

ROOT = Path(__file__).resolve().parents[2]
CLI = str(ROOT / "dist" / "cli.js")


def new_user(env, name):
    out = subprocess.run(["node", CLI, "usuario", "crear", name], env=env, capture_output=True, text=True, check=True)
    return re.search(r"astra_[A-Za-z0-9_-]+", out.stdout)[0]
    return re.search(r"astra_[A-Za-z0-9_-]+", out.stdout)[0]


def ready(url, process):
    for _ in range(80):
        if process.poll() is not None:
            raise RuntimeError("No arrancó el servidor de prueba")
        try:
            with urlopen(url, timeout=0.3) as res:
                if res.status == 200:
                    return
        except OSError:
            time.sleep(.1)
    raise TimeoutError(url)


class FakeOllama(BaseHTTPRequestHandler):
    """Solo lo que el servidor de Astra consulta al arrancar; la prueba no conversa con modelos."""

    def reply(self):
        data = {"/api/version": {"version": "prueba"},
                "/api/tags": {"models": [{"name": "prueba:latest", "size": 1}]},
                "/api/show": {"capabilities": ["completion", "tools"]}}.get(self.path)
        body = json.dumps(data or {"error": "no"}).encode()
        self.send_response(200 if data else 404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = reply

    def log_message(self, *args):
        pass


def run(temp, capture=None):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    with socket.socket() as s:
        s.bind(("127.0.0.1", 7861))
    url = f"http://127.0.0.1:{port}"
    env = {k: v for k, v in os.environ.items() if not k.startswith("ASTRA_")}
    env.update(ASTRA_LEARNING_TOKEN=secrets.token_hex(32), ASTRA_LEARNING_USERS="operator",
               ASTRA_LEARNING_DIR=str(temp / "data"), ASTRA_LEARNING_AUDIT=str(temp / "audit.log"),
               ASTRA_HOME=str(temp / "astra"))
    # El servidor de Astra no necesita un Ollama real para esta prueba.
    (temp / "astra").mkdir()
    fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeOllama)
    threading.Thread(target=fake.serve_forever, daemon=True).start()
    config = {"ollamaUrl": f"http://127.0.0.1:{fake.server_port}", "model": "prueba:latest"}
    (temp / "astra" / "config.json").write_text(json.dumps(config), encoding="utf8")
    operator, viewer = new_user(env, "operator"), new_user(env, "viewer")
    jobs = []
    try:
        jobs.append(subprocess.Popen([sys.executable, "-m", "learning.service"], env=env))
        ready("http://127.0.0.1:7861/api/version", jobs[0])
        jobs.append(subprocess.Popen(["node", CLI, "servidor", "--puerto", str(port)], env=env, stdout=subprocess.DEVNULL))
        ready(url + "/api/health", jobs[1])
        with sync_playwright() as pw:
            browser = pw.chromium.launch()
            ctx = browser.new_context(viewport={"width": 1440, "height": 960}, locale="es-MX",
                                      reduced_motion="reduce", color_scheme="light")
            page = ctx.new_page()
            failures = []
            page.on("pageerror", lambda error: failures.append(str(error)))
            page.route("https://**/*", lambda route: route.abort())
            assert ctx.request.get(url + "/api/learning").status == 401
            assert ctx.request.get(url + "/aprendizaje").status == 200
            for path in ["/learning/trainer.py", "/learning/web/index.html", "/src/learning.ts", "/package.json",
                         "/api/learning/../../package.json", "/aprendizaje/index.html"]:
                assert ctx.request.get(url + path).status == 404, path
            login = url + "/api/learning/login"
            assert ctx.request.post(login, data={"key": "astra_falsa"}).status == 401
            assert ctx.request.post(login, data={"key": viewer}).status == 403
            assert ctx.request.post(login, data={"key": operator}, headers={"Origin": "https://evil.example"}).status == 403
            assert ctx.request.get(url + "/api/learning").status == 401
            page.goto(url + "/aprendizaje")
            page.locator("#key").fill(operator)
            page.locator("#login").click()
            page.set_default_timeout(12000)
            expect(page.locator("#empty")).to_be_visible()
            assert ctx.request.get(url + "/api/learning").status == 200
            page.locator("#add").click()
            page.locator("#domain").select_option("html")
            page.locator("#batch").check()
            page.locator("#ideas").click()
            assert len(page.locator("#prompt").input_value().splitlines()) == 12
            page.locator("#prompt").fill("Portada\nCabecera")
            expect(page.locator("#batchHint")).to_be_visible()
            page.locator("#provider").select_option("manual")
            page.locator("#prompt").fill("Una portada para el catálogo de muebles")
            page.locator("#answer").fill("HTML incompleto")
            page.locator("#submitExample").click()
            page.locator("button.design:has(.failed)").click(timeout=20000)
            expect(page.locator("#answer")).to_have_value("HTML incompleto")
            page.locator("#answer").fill(HTML)
            page.locator("#submitExample").click()
            tile = page.locator("button.design:has(img)")
            expect(tile).to_be_visible(timeout=25000)
            expect(page.locator(".design img")).to_have_js_property("naturalWidth", 1440)
            if capture:
                expect(page.locator("#_toasts > div")).to_have_count(0)
                page.screenshot(path=str(capture / "aprendizaje.png"), full_page=True)
            tile.click()
            page.locator('[data-view="mobile"]').click()
            expect(page.locator("#shot")).to_have_js_property("naturalWidth", 390)
            page.locator('[data-view="code"]').click()
            expect(page.locator("#source")).to_contain_text("<h1>Un rincón")
            page.locator("#approve").click()
            expect(page.locator("#trainCount")).to_have_text("1 / 12")
            expect(page.locator("#train")).to_be_disabled()
            page.locator("#themeBtn").click()
            for width in (1280, 1024, 768, 390, 320):
                page.set_viewport_size({"width": width, "height": 844})
                dimensions = page.evaluate("() => [document.documentElement.scrollWidth, window.innerWidth]")
                assert dimensions[0] <= dimensions[1], dimensions
                if width == 390 and capture:
                    expect(page.locator("#_toasts > div")).to_have_count(0)
                    page.screenshot(path=str(capture / "movil.png"), full_page=True)
            page.set_viewport_size({"width": 1440, "height": 960})
            tile.click()
            page.locator("#reject").click()
            expect(page.locator("#trainCount")).to_have_text("0 / 12")
            assert not failures, failures
            browser.close()
        audit = (temp / "audit.log").read_text(encoding="utf8")
        assert "learning_examples" in audit and "portada" not in audit and "bosque" not in audit
    finally:
        fake.shutdown()
        for job in reversed(jobs):
            job.terminate()
            job.wait(timeout=10)


if __name__ == "__main__":
    with TemporaryDirectory() as directory:
        run(Path(directory), Path(sys.argv[1]) if len(sys.argv) == 2 else None)
    print("Flujo de revisión y acceso con claves de Astra verificado.")
