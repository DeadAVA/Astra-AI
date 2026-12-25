"""Servicio local del panel y API de inferencia para el cliente Astra."""
import hmac
import json
import os
from pathlib import Path
import re
import threading
import time

from flask import Flask, abort, request, send_file
from waitress import create_server
from werkzeug.exceptions import HTTPException

from . import inference, trainer, InputError
from .pipeline import Pipeline, busy, selection


def create_app(pipeline, token):
    if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", token):
        raise ValueError("Configura ASTRA_LEARNING_TOKEN con un secreto aleatorio de 32 a 128 caracteres.")
    app = Flask(__name__, static_folder=None)
    app.config.update(MAX_CONTENT_LENGTH=2 * 1024 * 1024, TRUSTED_HOSTS=["127.0.0.1", "localhost"])

    @app.before_request
    def authenticate():
        # El dashboard Node y el CLI no necesitan acceso directo desde navegadores.
        if "Origin" in request.headers or "Sec-Fetch-Site" in request.headers:
            abort(403)
        if request.path.startswith("/learning"):
            supplied = request.headers.get("Authorization", "").encode()
            if not hmac.compare_digest(supplied, ("Bearer " + token).encode()):
                abort(401)
        if request.method == "POST" and (not request.is_json or not isinstance(request.json, dict)):
            abort(400)

    @app.errorhandler(HTTPException)
    def http_error(error):
        return {"error": "Solicitud no permitida o recurso no disponible."}, error.code

    @app.errorhandler(InputError)
    def invalid(error):
        return {"error": str(error)}, 400

    @app.errorhandler(Exception)
    def failed(error):
        print(f"Error en el servicio ({type(error).__name__})", flush=True)
        return {"error": "Error interno del servicio de aprendizaje."}, 500

    @app.get("/learning")
    def overview():
        return pipeline.status()

    @app.post("/learning/examples")
    def enqueue():
        ids = pipeline.enqueue(request.json)
        return {"ok": True, "ids": ids}, 202

    @app.get("/learning/examples/<key>")
    def content(key):
        with pipeline.transaction() as db:
            item = db.execute("""SELECT answer FROM examples WHERE id=?
                AND (checks IS NOT NULL OR (provider='manual' AND status='failed'))""", (key,)).fetchone()
            if not item:
                abort(404)
            return {"answer": item["answer"]}

    @app.get("/learning/examples/<key>/<view>.png")
    def screenshot(key, view):
        if not re.fullmatch("[a-f0-9]{16}", key) or view not in ("mobile", "desktop"):
            abort(404)
        image = pipeline.root / "previews" / key / (view + ".png")
        if not image.is_file():
            abort(404)
        return send_file(image, mimetype="image/png", conditional=False)

    @app.post("/learning/examples/<key>/review")
    def review(key):
        pipeline.review(key, request.json.get("decision"))
        return {"ok": True}

    @app.post("/learning/train")
    def train():
        with pipeline.transaction() as db:
            key = pipeline.queue_train(db)
        return {"ok": True, "id": key}, 202

    @app.post("/learning/runs/<key>/promote")
    @app.post("/learning/rollback")
    def switch(key=None):
        if not pipeline.gpu.acquire(blocking=False):
            return {"error": "GPU ocupada. Vuelve a intentarlo en unos minutos."}, 409
        try:
            pipeline.switch(key)
            trainer.release()
            return {"ok": True}
        finally:
            pipeline.gpu.release()

    @app.get("/learning/knowledge")
    def knowledge_status():
        return pipeline.knowledge.status()

    @app.post("/learning/knowledge/sources")
    def knowledge_add():
        return {"ok": True, "id": pipeline.knowledge.add_source(request.json)}, 202

    @app.post("/learning/knowledge/sources/<key>/<action>")
    def knowledge_source(key, action):
        if not re.fullmatch("[a-f0-9]{16}", key) or action not in ("refresh", "delete"):
            abort(404)
        if action == "refresh":
            pipeline.knowledge.refresh(key)
        else:
            pipeline.knowledge.remove(key)
        return {"ok": True}

    @app.post("/learning/knowledge/notes")
    def knowledge_note():
        body = request.json
        origin = body.get("origin", "user")
        return {"ok": True, "id": pipeline.knowledge.add_note(body.get("title"), body.get("text"), origin)}

    @app.post("/learning/knowledge/search")
    def knowledge_search():
        body = request.json
        k = body.get("k", 6)
        if type(k) is not int:
            raise InputError("Cantidad de resultados inválida.")
        exclude = ("claude",) if body.get("excludeClaude") is True else ()
        return {"results": pipeline.knowledge.search(body.get("query"), k, exclude)}

    @app.get("/api/version")
    @app.get("/api/tags")
    @app.post("/api/show")
    @app.post("/api/chat")
    def ollama():
        chat = request.path == "/api/chat"
        if chat and not pipeline.gpu.acquire(blocking=False):
            return {"error": "La GPU está ocupada."}, 503
        try:
            with pipeline.transaction() as db:
                if chat and busy(db):
                    return {"error": "Entrenamiento en curso."}, 503
                adapter = pipeline.adapter(selection(db)["active"])
            body = request.json if request.method == "POST" else {}
            data = inference.respond(request.path, body, adapter)
            if chat and body.get("stream", True):
                return json.dumps(data) + "\n", 200, {"Content-Type": "application/x-ndjson"}
            return data
        finally:
            if chat:
                pipeline.gpu.release()

    return app


def worker(pipeline):
    while True:
        try:
            if not pipeline.process_one():
                time.sleep(0.5)
        except Exception as exc:
            # systemd reiniciará el servicio y marcará el trabajo interrumpido.
            print(f"Cola de aprendizaje detenida ({type(exc).__name__})", flush=True)
            os._exit(1)


def main():
    os.umask(0o077)
    root = Path(os.getenv("ASTRA_LEARNING_DIR", Path.home() / ".astra-learning"))
    if os.name == "posix":
        import fcntl
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        lock = (root / ".worker.lock").open("a")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    pipeline = Pipeline(root)
    app = create_app(pipeline, os.environ.get("ASTRA_LEARNING_TOKEN", ""))
    server = create_server(app, host="127.0.0.1", port=7861, threads=6, max_request_body_size=2 * 1024 * 1024)
    threading.Thread(target=worker, args=(pipeline,), daemon=True).start()
    server.run()


if __name__ == "__main__":
    main()
