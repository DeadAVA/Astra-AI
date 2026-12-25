"""Ejemplos de código (backend, bases de datos, frameworks) con razonamiento y pruebas.

Formato de la respuesta (el mismo que aprende el adaptador):

    <razonamiento>
    requisitos, casos borde y decisiones
    </razonamiento>
    <archivo ruta="app.py">
    código
    </archivo>
    <prueba ruta="test_app.py">
    pruebas
    </prueba>

Un ejemplo solo llega a revisión si sus pruebas pasan dentro del sandbox.
"""
import os
import re

from . import InputError
from .examples import check_text
from .sandbox import check_path, run_tests

DOMAINS = {
    "html": {"label": "Diseño web (HTML)", "runner": None},
    "python": {"label": "Backend Python", "runner": "pytest"},
    "node": {"label": "Backend Node.js", "runner": "node"},
    "sql": {"label": "Bases de datos (SQL)", "runner": "pytest"},
}

FORMAT = """Responde EXACTAMENTE con este formato y nada fuera de las etiquetas:
<razonamiento>
Analiza el encargo antes de programar: requisitos, casos borde, errores posibles y por qué eliges
cada decisión de diseño. Concreto, en español, máximo 250 palabras.
</razonamiento>
<archivo ruta="ruta/del/archivo">
contenido completo del archivo
</archivo>
(repite <archivo> para cada archivo necesario)
<prueba ruta="ruta/del/test">
pruebas automáticas que demuestren que funciona, incluidos casos borde y errores
</prueba>
Rutas relativas simples (letras, números, guiones, puntos y /). Sin bloques ``` dentro de las etiquetas.
Las pruebas se ejecutan sin red, sin servicios externos y sin variables de entorno: no dependas de ellos.
Si necesitas tokens, contraseñas o claves en el código o las pruebas, usa valores evidentemente falsos
como "token-de-prueba" o "clave-fake-123"; nunca algo que parezca una credencial real."""

RULES = {
    "python": """Python 3.12. Solo puedes usar la biblioteca estándar y estos paquetes: fastapi, pydantic
(con EmailStr), python-multipart (formularios y UploadFile), httpx, flask, sqlalchemy y pytest. No uses
jose, jwt, passlib ni bcrypt: no están instalados. En autenticación usa claves evidentemente falsas
(SECRET_KEY = "clave-de-prueba"), no copies las claves de ejemplo de la documentación. Las pruebas usan pytest (archivos test_*.py). Para APIs usa
fastapi.testclient.TestClient o el cliente de pruebas de Flask. Para datos usa sqlite3 o SQLAlchemy con
SQLite en memoria.
Errores frecuentes que debes evitar: con SQLAlchemy y SQLite en memoria usa
create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool) y crea las
tablas (Base.metadata.create_all) antes de usarlas; cada prueba debe partir de un estado limpio (fixtures);
en Pydantic v2 usa model_config = ConfigDict(from_attributes=True) y model_dump(), no class Config ni dict().""",
    "node": """Node.js 24 con módulos ES (.mjs). Solo puedes usar los módulos de Node (incluido node:sqlite)
y estos paquetes: express, supertest y zod. Las pruebas usan node:test y node:assert/strict en archivos
*.test.mjs. Exporta la app de Express sin llamar a listen() para probarla con supertest.
Errores frecuentes que debes evitar: importa con la extensión completa ('./app.mjs'); los manejadores de
error de Express llevan 4 parámetros (err, req, res, next); reinicia el estado en memoria entre pruebas.""",
    "sql": """SQL de SQLite. Entrega el esquema y las consultas en archivos .sql (por ejemplo schema.sql,
consultas.sql) y pruebas en Python con pytest y sqlite3 (base en memoria) que carguen esos archivos
y verifiquen los resultados exactos, restricciones e índices. Explica en el razonamiento el modelo
de datos, la normalización y el uso de índices.
Errores frecuentes que debes evitar: en SQLite las restricciones CHECK no pueden usar funciones no
deterministas (datetime('now'), random()); activa PRAGMA foreign_keys = ON en cada conexión; los
solapamientos de horarios se impiden con un TRIGGER (BEFORE INSERT ... RAISE(ABORT, ...)), no con CHECK;
guarda fechas como texto ISO 8601 y compáralas como texto.""",
}

# Instrucción breve con la que se entrena y se evalúa el adaptador (la larga solo guía al generador).
TRAIN_SYSTEM = {
    "html": "Genera un documento HTML5 completo, estático y adaptable a móvil para el encargo.",
    **{d: (f"Eres un ingeniero de software experto en {DOMAINS[d]['label']}. Razona el encargo dentro de "
           "<razonamiento>, entrega el código completo en <archivo ruta=\"…\"> y pruebas en <prueba ruta=\"…\">.")
       for d in ("python", "node", "sql")},
}

_TEST_NAME = re.compile(r"(?:^|/)(?:test_[\w.-]+\.py|[\w.-]+_test\.py|[\w.-]+\.test\.m?js)$")
# El cierre puede no coincidir (<prueba>…</archivo>): los modelos locales a veces los cruzan.
_BLOCK = re.compile(r'<(razonamiento|archivo|prueba)(?:\s+ruta="([^"]*)")?\s*>\n?(.*?)\n?</(?:razonamiento|archivo|prueba)>', re.S)


REPAIR = """Tu respuesta anterior no superó la validación:

{error}

Corrige el problema (en el código o en las pruebas, según dónde esté el error real) y responde de
nuevo con la solución COMPLETA en el mismo formato: <razonamiento>, <archivo> y <prueba>. En el
razonamiento explica brevemente qué fallaba y cómo lo corregiste."""


def check_domain(domain):
    if domain not in DOMAINS:
        raise InputError("Tema no válido.")
    return domain


def generator_system(domain, context=""):
    parts = [f"Eres un ingeniero de software senior especializado en {DOMAINS[domain]['label']}. "
             "Resuelve el encargo con código correcto, seguro y claro, y demuéstralo con pruebas.",
             RULES[domain], FORMAT]
    if context:
        parts.append("Documentación de referencia (úsala si aplica; no la copies si no es relevante):\n\n" + context)
    return "\n\n".join(parts)


def _strip_fence(text):
    text = text.strip("\n")
    match = re.fullmatch(r"\s*```[\w+-]*\n(.*?)\n?```\s*", text, re.S)
    return match.group(1) if match else text


def parse(answer):
    """Devuelve (razonamiento, archivos, pruebas). Las listas son (ruta, contenido)."""
    check_text(answer, allow_placeholders=True)
    reasoning, files, tests = None, [], []
    rest = re.sub(r"```[\w+-]*", "", _BLOCK.sub("", answer))
    if rest.strip():
        raise InputError("Hay texto fuera de las etiquetas <razonamiento>, <archivo> y <prueba>.")
    for kind, path, body in _BLOCK.findall(answer):
        if kind == "razonamiento":
            if reasoning is not None:
                raise InputError("Incluye un solo bloque <razonamiento>.")
            reasoning = body.strip()
            continue
        target = files if kind == "archivo" else tests
        body = _strip_fence(body)
        if len(body.encode()) > 64 * 1024:
            raise InputError(f"{path} supera 64 KiB.")
        target.append((check_path(path), body.rstrip() + "\n"))
    # Los modelos a veces entregan las pruebas como <archivo ruta="test_….py">: se reconocen por el nombre.
    if not tests:
        tests = [f for f in files if _TEST_NAME.search(f[0])]
        files = [f for f in files if not _TEST_NAME.search(f[0])]
    if not reasoning or len(reasoning) > 6000:
        raise InputError("Incluye un <razonamiento> de hasta 6000 caracteres.")
    if not tests:
        raise InputError("Incluye al menos una <prueba>.")
    if len(files) + len(tests) > 20:
        raise InputError("Usa como máximo 20 archivos.")
    return reasoning, files, tests


def render(reasoning, files, tests):
    """Forma canónica: la que se guarda y se usa para entrenar."""
    parts = [f"<razonamiento>\n{reasoning.strip()}\n</razonamiento>"]
    parts += [f'<archivo ruta="{p}">\n{c.rstrip()}\n</archivo>' for p, c in files]
    parts += [f'<prueba ruta="{p}">\n{c.rstrip()}\n</prueba>' for p, c in tests]
    return "\n".join(parts)


def validate(domain, answer, tests_override=None):
    """Ejecuta las pruebas. Con ``tests_override`` se usan las pruebas de otro ejemplo (evaluación)."""
    reasoning, files, tests = parse(answer)
    if domain == "node" and not all(p.endswith((".test.mjs", ".test.js")) for p, _ in tests_override or tests):
        raise InputError("En Node las pruebas deben llamarse *.test.mjs.")
    if domain in ("python", "sql") and not all(p.rsplit("/", 1)[-1].startswith("test_") and p.endswith(".py")
                                                 for p, _ in tests_override or tests):
        raise InputError("En Python las pruebas deben llamarse test_*.py.")
    result = run_tests(DOMAINS[domain]["runner"], files, tests_override or tests)
    minimum = int(os.getenv("ASTRA_MIN_TESTS", "2"))
    if tests_override is None and result["passed"] < minimum:
        raise InputError(f"Solo hay {result['passed']} prueba(s). Incluye al menos {minimum} que cubran "
                         "el caso normal y los casos borde o de error.")
    return {
        "domain": domain, "runner": result["runner"], "passed": result["passed"],
        "files": [p for p, _ in files], "tests": [p for p, _ in tests],
        "reasoningChars": len(reasoning), "output": result["output"],
    }, render(reasoning, files, tests)
