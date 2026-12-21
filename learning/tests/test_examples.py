import os
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from learning import examples


def page(body, css=""):
    return (
        '<!doctype html><html lang="es"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        f'<title>Estudio</title><style>{css}</style></head><body>{body}</body></html>'
    )


class ProviderTests(unittest.TestCase):
    @patch.dict(os.environ, {"ASTRA_ANTHROPIC_API_KEY": "dummy"}, clear=True)
    @patch("learning.examples._post")
    def test_requires_opt_in_and_strips_fences(self, post):
        self.assertEqual(list(examples.providers()), ["ollama"])
        with self.assertRaises(ValueError):
            examples.generate("Rediseña el catálogo", "claude")
        post.assert_not_called()
        os.environ["ASTRA_ALLOW_CLAUDE_TRAINING"] = "1"
        content = page("Catálogo")
        post.return_value = {"content": [{"type": "text", "text": f"```html\n{content}\n```"}]}
        self.assertEqual(examples.generate("Catálogo", "claude"), content)
        self.assertEqual(post.call_count, 1)
        self.assertEqual(post.call_args.args[2]["x-api-key"], "dummy")

    @patch.dict(os.environ, {}, clear=True)
    @patch("learning.examples._post")
    def test_local_only(self, post):
        post.return_value = {"remote_model": "remote"}
        with self.assertRaises(ValueError):
            examples.generate("No enviar", "ollama")
        self.assertEqual(post.call_count, 1)
        self.assertNotIn("No enviar", repr(post.call_args))
        post.side_effect = [{}, {"message": {"content": page("Catálogo")}}]
        self.assertEqual(examples.generate("Catálogo", "ollama"), page("Catálogo"))
        url, payload = post.call_args.args
        self.assertEqual(url, "http://127.0.0.1:11434/api/chat")
        self.assertEqual(payload["keep_alive"], 0)
        os.environ["ASTRA_OLLAMA_URL"] = "http://localhost:11434@example.com:11434"
        with self.assertRaises(ValueError):
            examples.generate("No enviar", "ollama")

    @patch("learning.examples._post")
    def test_credentials_rejected_before_request(self, post):
        for secret in ["API_KEY=sensitive", 'Bearer AB3j1y37562', "sk-ant-" + "x" * 20,
                       'postgres://person:pass@example.com/db', '{"password":"sensitive"}']:
            with self.subTest(secret=secret), self.assertRaisesRegex(ValueError, "credencial"):
                examples.generate(secret, "ollama")
        post.assert_not_called()

    @patch("learning.examples.build_opener")
    def test_upstream_error_not_echoed(self, opener):
        opener.return_value.open.side_effect = HTTPError("https://example.com", 400, "private", {}, None)
        with self.assertRaisesRegex(ValueError, "HTTP 400") as exc:
            examples.generate("Ficha de colección", "ollama")
        self.assertNotIn("private", str(exc.exception))


@unittest.skipUnless(all(find_spec(p) for p in ("playwright", "html5lib", "tinycss2")),
                     "Se requieren las dependencias de requirements-preview.txt")
class ValidationTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    @patch("learning.examples._render")
    def test_rejects_unsafe_or_broken_html_before_browser(self, render):
        for answer in [
            "<main>incompleto</main>",
            page("<script>alert(1)</script>"),
            page('<a href="java&#x73;cript:alert(1)">Comprar</a>'),
            page('<a href="#inexistente">Ver</a>'),
            page('<iframe src="file:///etc/passwd"></iframe>'),
            page('<img alt="mesa" src="https://example.com/photo.jpg">'),
            page('<div onpointerenter="alert(1)">Texto</div>'),
            page('<p id="a">Uno</p><p id="a">Dos</p>'),
            page('<meta http-equiv="refresh" content="0;url=http://example.org">'),
            page("Import", r'@\69mport "https://example.com";'),
            page("Escapes", r"body {background: u\72l(file:///local)}"),
            page("Fondos", 'body {background: image-set("https://example.org" 2x)}'),
            page("Token", "/* token=private */"),
        ]:
            with self.subTest(answer=answer), self.assertRaises(ValueError):
                examples.validate("Crea una colección", answer, self.root)
        render.assert_not_called()

    def test_screenshots_and_internal_links(self):
        answer = page(
            '<a href="#mesas">Colección</a><h1 id="mesas">Mesas</h1>'
            '<svg width="40" height="40" viewBox="0 0 40 40"><circle cx="20" cy="20" r="16"/></svg>',
            'body {margin:0;font-family:system-ui} @media(max-width:400px){h1{color:green}}',
        )
        result = examples.validate("Crea una colección", answer, self.root)
        self.assertEqual(result["links"], 1)
        for name, width in (("desktop", 1440), ("mobile", 390)):
            png = (self.root / f"{name}.png").read_bytes()
            self.assertEqual(png[:8], b"\x89PNG\r\n\x1a\n")
            self.assertEqual(int.from_bytes(png[16:20], "big"), width)
            self.assertEqual(result[name]["width"], width)

    def test_mobile_overflow_and_invalid_image(self):
        for answer, message in [
            (page('<div style="width:600px">Ficha</div>'), "390 px"),
            (page('<p>Ficha</p><img alt="Mesa" src="data:image/png;base64,AAAA">'), "imagen"),
        ]:
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                examples.validate("Crea una colección", answer, self.root)
        self.assertEqual(list(self.root.iterdir()), [])
