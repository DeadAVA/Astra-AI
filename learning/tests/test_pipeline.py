import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from learning import trainer, examples, inference, InputError
from learning.pipeline import Pipeline
from learning.service import create_app
from learning.export import export

TOKEN = "test" * 10
HEADERS = {"Authorization": "Bearer " + TOKEN}


class Workflow(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.enterContext(patch.dict(os.environ, {
            "ASTRA_AUTO_TRAIN": "1", "ASTRA_MIN_TRAIN": "1", "ASTRA_MIN_EVAL": "1",
            "ASTRA_ALLOW_CLAUDE_TRAINING": "1", "ASTRA_ANTHROPIC_API_KEY": "fake",
        }))
        self.pipeline = Pipeline(Path(tmp.name))
        self.client = create_app(self.pipeline, TOKEN).test_client()
        self.validate = self.enterContext(patch.object(examples, "validate", return_value={"images": 0}))
        self.train = self.enterContext(patch.object(trainer, "train", side_effect=self.fit))
        self.generate = self.enterContext(patch.object(trainer, "generate", return_value="html"))
        self.enterContext(patch.object(examples, "unload_ollama"))
        self.loss = 0.5

    def fit(self, rows, test, output, active, report):
        self.assertTrue({x["id"] for x in rows}.isdisjoint(x["id"] for x in test))
        output.mkdir(parents=True)
        (output / "adapter_model.safetensors").touch()
        (output / "adapter_config.json").write_text(json.dumps(dict(
            revision=trainer.REVISION, base_model_name_or_path=trainer.MODEL, peft_type="LORA")))
        report("Entrenando")
        return dict(base_loss=1, candidate_loss=self.loss, active_loss=0.5 if active else None)

    def post(self, path, code=200, **params):
        result = self.client.post("/learning" + path, json=params, headers=HEADERS)
        self.assertEqual(result.status_code, code, result.data)
        return result.json

    def example(self, prompt, split):
        key, = self.post("/examples", 202, prompt=prompt, provider="manual",
                         answer=prompt + " HTML", split=split)["ids"]
        self.assertTrue(self.pipeline.process_one())
        self.post(f"/examples/{key}/review", decision="approved")
        return key

    def run_job(self):
        self.assertTrue(self.pipeline.process_one())
        return self.pipeline.status()["runs"][0]

    def test_auth_cloud_opt_in_and_atomic_batch(self):
        self.assertEqual(self.client.get("/learning").status_code, 401)
        self.assertEqual(self.client.get("/api/tags", headers={"Origin": "https://other.test"}).status_code, 403)
        self.assertEqual(self.client.get("/api/tags").json["models"], [])
        self.post("/examples", 400, provider="claude", split="train", prompt="Mesa")
        self.post("/examples", 400, provider="claude", split="train", prompts=["Mesa", " api_key=sensitive "],
                  confirmCloud=True)
        self.assertEqual(self.pipeline.status()["examples"], [])
        with patch.object(examples, "generate", return_value="solo una respuesta") as generate:
            self.post("/examples", 202, provider="claude", split="train",
                      prompts=["Mesa", "Banco"], confirmCloud=True)
            self.pipeline.process_one()
            self.pipeline.process_one()
            self.assertEqual(generate.call_count, 2)
            self.assertEqual([x["status"] for x in self.pipeline.status()["examples"]], ["failed", "pending"])
            self.assertFalse(self.pipeline.process_one())
            self.train.assert_not_called()

    def test_reviews_gates_promotion_inference_rollback(self):
        first = self.example("Portada", "train")
        self.post("/train", 400)
        self.post("/examples", 400, provider="ollama", split="eval", prompt="  PORTADA  ")
        holdout = self.example("Contacto", "eval")
        self.post(f"/examples/{first}/review", 400, decision="rejected")
        self.post("/train", 400)
        run = self.run_job()
        self.assertEqual(run["metrics"]["preview"], holdout)
        self.assertEqual(run["status"], "ready")
        self.assertIsNone(self.pipeline.status()["active"])
        self.post(f"/runs/{run['id']}/promote")
        self.assertEqual(self.client.get("/api/tags").json["models"][0]["name"], inference.NAME)
        self.generate.return_value = '<tool_call>{"name":"read_file","arguments":{"path":"x"}}</tool_call>'
        response = self.client.post("/api/chat", json={
            "model": inference.NAME, "messages": [{"role": "user", "content": "Lee x"}],
            "tools": [{"function": {"name": "read_file"}}], "stream": True})
        self.assertEqual(response.mimetype, "application/x-ndjson")
        self.assertEqual(json.loads(response.data)["message"]["tool_calls"][0]["function"]["name"], "read_file")
        self.assertEqual(self.generate.call_args.args[0].name, run["id"])

        self.example("Producto", "train")
        self.loss = 0.7  # improves over base but loses against active
        worse = self.run_job()
        self.assertEqual(worse["status"], "worse")
        self.post(f"/runs/{worse['id']}/promote", 400)
        self.assertEqual(self.pipeline.status()["active"], run["id"])
        self.post("/train", 202)
        self.loss = 0.3
        second = self.run_job()
        self.post(f"/runs/{second['id']}/promote")
        self.assertEqual(self.pipeline.status()["active"], second["id"])
        self.post("/rollback")
        self.assertEqual(self.pipeline.status()["active"], run["id"])
        self.post("/rollback")
        self.assertIsNone(self.pipeline.status()["active"])

    def test_invalid_preview_failed_job_and_recovery(self):
        self.example("A", "train")
        self.example("B", "eval")
        self.validate.side_effect = InputError("No cabe en móvil")
        run = self.run_job()
        self.assertEqual(run["status"], "failed")
        self.post(f"/runs/{run['id']}/promote", 400)
        self.post("/train", 202)
        self.train.side_effect = RuntimeError("token=privado")
        self.assertNotIn("privado", self.run_job()["error"])
        self.post("/examples", 202, prompt="C", split="train", provider="claude", confirmCloud=True)
        with self.pipeline.transaction() as db:
            db.execute("UPDATE examples SET status='running' WHERE prompt='C'")
        restarted = Pipeline(self.pipeline.root)
        self.assertFalse(restarted.process_one())
        self.assertEqual(restarted.status()["examples"][0]["status"], "failed")

    def test_only_explicit_valid_calls_for_available_tools(self):
        tools = [{"function": {"name": "list_dir"}}]
        call = '<tool_call>{"name":"list_dir","arguments":{}}</tool_call>'
        for text in [call + "<tool_call>", "<html>" + call + "</html>",
                     call.replace("list_dir", "run_command"), "<tool_call>malformed</tool_call>"]:
            self.assertEqual(inference.message(text, tools)["content"], text)

    def test_export_only_approved_and_keeps_holdout_separate(self):
        self.pipeline.auto = False
        self.example("Galería", "train")
        self.example("Sección", "eval")
        unapproved = self.example("Descartado", "train")
        self.post(f"/examples/{unapproved}/review", decision="rejected")
        folder = self.pipeline.root / "export"
        export(self.pipeline.root, folder)
        for split, prompt in (("train", "Galería"), ("eval", "Sección")):
            messages = json.loads((folder / f"{split}.jsonl").read_text(encoding="utf-8"))["messages"]
            self.assertEqual([m["content"] for m in messages], [prompt, prompt + " HTML"])
        with self.assertRaises(FileExistsError):
            export(self.pipeline.root, folder)
