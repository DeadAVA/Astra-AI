"""Cola persistente. Sólo el proceso local escribe el catálogo y los adaptadores."""
from contextlib import contextmanager, closing
from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import secrets
import sqlite3
import threading
import unicodedata

from . import examples, trainer, InputError


def now():
    return datetime.now(timezone.utc).isoformat()


def digest(value):
    normalized = unicodedata.normalize("NFKC", value)
    return hashlib.sha256(" ".join(normalized.split()).encode()).hexdigest()


def busy(db):
    return db.execute("SELECT 1 FROM runs WHERE status IN ('queued','running')").fetchone()


def selection(db):
    return db.execute("SELECT active, previous FROM versions").fetchone()


class Pipeline:
    def __init__(self, root: Path):
        self.root = root.resolve()
        if self.root.is_relative_to(Path(__file__).resolve().parents[1]):
            raise InputError("Usa una carpeta de datos fuera del repositorio.")
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.gpu = threading.Lock()
        self.min_train = int(os.getenv("ASTRA_MIN_TRAIN", "12"))
        self.min_eval = int(os.getenv("ASTRA_MIN_EVAL", "3"))
        if min(self.min_train, self.min_eval) < 1:
            raise InputError("Se requieren conjuntos de entrenamiento y evaluación no vacíos.")
        self.auto = os.getenv("ASTRA_AUTO_TRAIN") == "1"
        with self.transaction() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS examples (
                  id TEXT PRIMARY KEY, created TEXT, prompt TEXT, prompt_hash TEXT,
                  answer TEXT, answer_hash TEXT, provider TEXT, model TEXT,
                  split TEXT, status TEXT, checks TEXT, error TEXT
                );
                CREATE INDEX IF NOT EXISTS prompts ON examples(prompt_hash);
                CREATE INDEX IF NOT EXISTS answers ON examples(answer_hash);
                CREATE TABLE IF NOT EXISTS runs (
                  id TEXT PRIMARY KEY, created TEXT, status TEXT, stage TEXT,
                  snapshot TEXT, baseline TEXT, trainCount INTEGER, evalCount INTEGER,
                  metrics TEXT, error TEXT
                );
                CREATE TABLE IF NOT EXISTS versions (active TEXT, previous TEXT);
                INSERT INTO versions SELECT NULL, NULL WHERE NOT EXISTS (SELECT 1 FROM versions);
            """)
            # Never repeat a possibly paid call or a partially completed training job.
            for table in ("examples", "runs"):
                db.execute(f"UPDATE {table} SET status='failed',error=? WHERE status='running'",
                           ("El servicio se reinició durante el trabajo. Revisa antes de reintentar.",))

    @contextmanager
    def transaction(self):
        with closing(sqlite3.connect(self.root / "learning.sqlite3")) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("BEGIN IMMEDIATE")
            yield db

    def status(self):
        with self.transaction() as db:
            items = [dict(row) for row in db.execute("""
                SELECT id,created,prompt,provider,model,split,status,checks,error
                FROM examples ORDER BY rowid DESC""")]
            for item in items:
                if item["checks"]:
                    item["checks"] = json.loads(item["checks"])
            runs = [dict(row) for row in db.execute("""
                SELECT id,created,status,stage,trainCount,evalCount,metrics,error,baseline
                FROM runs ORDER BY rowid DESC""")]
            for run in runs:
                if run["metrics"]:
                    run["metrics"] = json.loads(run["metrics"])
            return dict(examples=items, runs=runs, providers=examples.providers(),
                        minTrain=self.min_train, minEval=self.min_eval, autoTrain=self.auto,
                        baseModel=trainer.MODEL, **dict(selection(db)))

    def enqueue(self, body):
        provider = body.get("provider")
        split = body.get("split")
        models = {**examples.providers(), "manual": "HTML propio"}
        if not isinstance(provider, str) or provider not in models or split not in ("train", "eval"):
            raise InputError("Revisa el origen y el uso del ejemplo.")
        if provider == "claude" and body.get("confirmCloud") is not True:
            raise InputError("Confirma el envío a Claude antes de generar.")
        answer = body.get("answer")
        if provider == "manual":
            examples.check_text(answer)
            answer = answer.strip()
            if len(answer) > 65536:
                raise InputError("El HTML supera 65 536 caracteres.")
        elif answer is not None:
            raise InputError("Para enviar código selecciona HTML propio.")
        prompts = body.get("prompts", [body.get("prompt")])
        if not isinstance(prompts, list) or not 1 <= len(prompts) <= (1 if answer else 20):
            raise InputError("Agrega de 1 a 20 instrucciones, o un único ejemplo manual.")
        ids = []
        with self.transaction() as db:
            waiting = db.execute("SELECT count(*) FROM examples WHERE status='queued'").fetchone()[0]
            if waiting + len(prompts) > 100:
                raise InputError("La cola está llena. Espera a que se procesen los ejemplos.")
            for prompt in prompts:
                examples.check_text(prompt)
                prompt = prompt.strip()
                if len(prompt) > 2000:
                    raise InputError("Cada instrucción admite hasta 2000 caracteres.")
                key = digest(prompt.casefold())
                if db.execute("""SELECT 1 FROM examples WHERE prompt_hash=?
                    AND status!='failed' AND (status!='rejected' OR split!=?)""", (key, split)).fetchone():
                    raise InputError("Instrucción repetida. Separa tareas distintas para evaluar.")
                item_id = secrets.token_hex(8)
                db.execute("""INSERT INTO examples
                    (id,created,prompt,prompt_hash,answer,provider,model,split,status)
                    VALUES (?,?,?,?,?,?,?,?,'queued')""",
                           (item_id, now(), prompt, key, answer, provider, models[provider], split))
                ids.append(item_id)
        return ids

    def review(self, key, decision):
        if decision not in ("approved", "rejected"):
            raise InputError("Decisión no válida.")
        with self.transaction() as db:
            if busy(db):
                raise InputError("Espera a que termine el entrenamiento.")
            item = db.execute("SELECT * FROM examples WHERE id=? AND checks IS NOT NULL", (key,)).fetchone()
            if not item:
                raise InputError("Ejemplo sin validar o inexistente.")
            if decision == "approved" and db.execute("""
                SELECT 1 FROM examples WHERE id!=? AND status='approved'
                AND (prompt_hash=? OR answer_hash=?)""", (key, item["prompt_hash"], item["answer_hash"])).fetchone():
                raise InputError("Ya se aprobó una versión de esta instrucción o respuesta.")
            db.execute("UPDATE examples SET status=? WHERE id=?", (decision, key))
            if self.auto and decision == "approved" and item["status"] != "approved":
                self.queue_train(db, automatic=True)

    def queue_train(self, db, automatic=False):
        if busy(db):
            raise InputError("Ya hay un entrenamiento pendiente.")
        snapshot = {"train": [], "eval": []}
        for row in db.execute("SELECT id,split FROM examples WHERE status='approved' ORDER BY rowid"):
            snapshot[row["split"]].append(row["id"])
        n, m = len(snapshot["train"]), len(snapshot["eval"])
        if n < self.min_train or m < self.min_eval:
            if automatic:
                return
            raise InputError(f"Se requieren {self.min_train} ejemplos para entrenar y {self.min_eval} para evaluar.")
        if automatic:
            last = db.execute("SELECT snapshot FROM runs ORDER BY rowid DESC LIMIT 1").fetchone()
            if last and len(set(snapshot["train"]) - set(json.loads(last[0])["train"])) < self.min_train:
                return
        key = secrets.token_hex(8)
        db.execute("""INSERT INTO runs
            (id,created,status,stage,snapshot,baseline,trainCount,evalCount)
            VALUES (?,?,'queued','En cola',?,?,?,?)""",
                   (key, now(), json.dumps(snapshot), selection(db)["active"], n, m))
        return key

    def adapter(self, key):
        return self.root / "adapters" / key if key else None

    def switch(self, key=None):
        with self.transaction() as db:
            if busy(db):
                raise InputError("Espera a que termine el entrenamiento.")
            active, previous = selection(db)
            if key:
                run = db.execute("SELECT * FROM runs WHERE id=? AND status='ready'", (key,)).fetchone()
                if not run or run["baseline"] != active:
                    raise InputError("Se necesita una mejora evaluada contra la versión actual.")
                approved = {r[0] for r in db.execute("SELECT id FROM examples WHERE status='approved'")}
                if any(not approved.issuperset(ids) for ids in json.loads(run["snapshot"]).values()):
                    raise InputError("Se retiraron ejemplos de esta versión. Vuelve a entrenar.")
                target, backup = key, active
            else:
                if not active:
                    raise InputError("No hay adaptador activo.")
                target, backup = previous, None
            if target:
                trainer.check_adapter(self.adapter(target))
            db.execute("UPDATE versions SET active=?,previous=?", (target, backup))

    def _example(self, row):
        key, prompt = row["id"], row["prompt"]
        answer = row["answer"]
        if not answer:
            provider = row["provider"]
            if examples.providers().get(provider) != row["model"]:
                raise InputError("Cambió el proveedor o el modelo. Vuelve a enviar el ejemplo.")
            if provider == "ollama":
                with self.gpu:
                    trainer.release()
                    answer = examples.generate(prompt, provider)
            else:
                answer = examples.generate(prompt, provider)
        checksum = digest(answer)
        with self.transaction() as db:
            if db.execute("""SELECT 1 FROM examples WHERE answer_hash=?
                AND (status!='rejected' OR split!=?)""", (checksum, row["split"])).fetchone():
                raise InputError("El HTML ya existe en el conjunto de datos.")
        checks = examples.validate(prompt, answer, self.root / "previews" / key)
        with self.transaction() as db:
            db.execute("""UPDATE examples SET answer=?,answer_hash=?,checks=?,status='pending'
                       WHERE id=?""", (answer, checksum, json.dumps(checks), key))

    def _train(self, row):
        key = row["id"]
        snapshot = json.loads(row["snapshot"])

        def report(stage):
            with self.transaction() as db:
                db.execute("UPDATE runs SET stage=? WHERE id=?", (stage, key))

        with self.transaction() as db:
            data = {item["id"]: dict(item) for item in db.execute(
                "SELECT id,prompt,answer FROM examples WHERE status='approved'")}
        output = self.adapter(key)
        with self.gpu:
            metrics = trainer.train([data[k] for k in snapshot["train"]],
                                    [data[k] for k in snapshot["eval"]],
                                    output, self.adapter(row["baseline"]), report)
        losses = [metrics["base_loss"]]
        if row["baseline"]:
            losses.append(metrics["active_loss"])
        candidate = metrics["candidate_loss"]
        if any(not isinstance(v, (float, int)) or not math.isfinite(v) or v < 0
               for v in [*losses, candidate]):
            raise InputError("Resultado de evaluación inválido.")
        status = "ready" if candidate < min(losses) else "worse"
        error = None
        if status == "ready":
            report("Probando el adaptador en una tarea reservada")
            reference = data[snapshot["eval"][0]]
            try:
                with self.gpu:
                    try:
                        answer = trainer.generate(output, [
                            {"role": "system", "content": examples.SYSTEM},
                            {"role": "user", "content": reference["prompt"]},
                        ], [], 2048)
                    finally:
                        trainer.release()
                examples.validate(reference["prompt"], examples.strip_fences(answer),
                                  self.root / "previews" / key)
                metrics["preview"] = reference["id"]
            except InputError as exc:
                error = f"El HTML del candidato no pasó la revisión. {exc}"
                status = "failed"
        with self.transaction() as db:
            db.execute("""UPDATE runs SET status=?,stage='Evaluado',metrics=?,error=? WHERE id=?""",
                       (status, json.dumps(metrics, allow_nan=False), error, key))

    def process_one(self):
        with self.transaction() as db:
            for table in ("runs", "examples"):
                row = db.execute(f"SELECT * FROM {table} WHERE status='queued' ORDER BY rowid LIMIT 1").fetchone()
                if row:
                    db.execute(f"UPDATE {table} SET status='running' WHERE id=?", (row["id"],))
                    break
            else:
                return False
        try:
            if table == "runs":
                self._train(row)
            else:
                self._example(row)
        except Exception as exc:
            # Nunca devolver trazas, respuestas de proveedores o valores de entorno.
            message = "No se pudo completar el trabajo. Revisa el servicio y sus dependencias."
            if isinstance(exc, InputError):
                message = str(exc)[:240]
            elif "out of memory" in str(exc).lower():
                message = "Memoria insuficiente. Libera la GPU o reduce ASTRA_TRAIN_TOKENS."
            print(f"Trabajo {row['id']} fallido ({type(exc).__name__})", flush=True)
            with self.transaction() as db:
                db.execute(f"UPDATE {table} SET status='failed',error=? WHERE id=?", (message, row["id"]))
        return True
