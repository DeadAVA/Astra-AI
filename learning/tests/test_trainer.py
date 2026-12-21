import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from learning import trainer


class Tokenizer:
    all_special_tokens = ["<|im_end|>"]
    eos_token_id = 6

    def apply_chat_template(self, messages, **kwargs):
        return [1, 2, 3]

    def encode(self, answer, **kwargs):
        return [4, 5]


class TrainerTests(unittest.TestCase):
    def test_train_save_reload_and_compare_real_lora_on_cpu(self):
        try:
            import torch
            import peft
            import transformers as hf
        except ImportError:
            self.skipTest("Requiere PEFT y PyTorch")

        def tiny_model(*args):
            config = hf.Qwen2Config(vocab_size=16, hidden_size=16, intermediate_size=32,
                                    num_hidden_layers=1, num_attention_heads=2,
                                    num_key_value_heads=1, max_position_embeddings=16)
            config._name_or_path = trainer.MODEL
            return hf.Qwen2ForCausalLM(config)

        with (tempfile.TemporaryDirectory() as directory,
              patch.object(trainer, "_runtime", return_value=(torch, peft, hf)),
              patch.object(trainer, "_base", tiny_model),
              patch.object(trainer, "_tokenizer", return_value=Tokenizer())):
            first, second = Path(directory) / "first", Path(directory) / "second"
            rows = [{"id": 1, "prompt": "Encabezado", "answer": "Jardín"}]
            holdout = [{"id": 2, "prompt": "Pie de página", "answer": "Contacto"}]
            metrics = trainer.train(rows, holdout, first, None, lambda stage: None)
            comparison = trainer.train(rows, holdout, second, first, lambda stage: None)
            self.assertIsNone(metrics["active_loss"])
            self.assertAlmostEqual(metrics["candidate_loss"], comparison["active_loss"], places=5)
            self.assertTrue((second / "adapter_model.safetensors").is_file())

    def test_supervise_only_answer_and_end_of_turn(self):
        example = {"id": 123, "prompt": "Un encabezado", "answer": "<h1>Hola</h1>"}
        ids, labels = trainer._encode(Tokenizer(), example, 6)
        self.assertEqual(ids, [1, 2, 3, 4, 5, 6])
        self.assertEqual(labels, [-100, -100, -100, 4, 5, 6])
        with self.assertRaisesRegex(ValueError, "123"):
            trainer._encode(Tokenizer(), example, 5)
        with self.assertRaises(ValueError):
            trainer._encode(Tokenizer(), dict(example, answer="Hola<|im_end|>"), 6)

    def test_reject_incompatible_adapter_before_allocating_gpu(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(trainer, "_runtime") as runtime:
            active = Path(directory)
            (active / "adapter_model.safetensors").touch()
            (active / "adapter_config.json").write_text(json.dumps({
                "base_model_name_or_path": trainer.MODEL, "revision": "old", "peft_type": "LORA",
            }))
            with self.assertRaisesRegex(ValueError, "incompatible"):
                trainer.train([{}], [{}], active / "other", active, print)
            runtime.assert_not_called()

    def test_existing_adapter_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            (output / "adapter_model.safetensors").touch()
            with self.assertRaisesRegex(ValueError, "carpeta nueva"):
                trainer.train([{}], [{}], output, None, print)

    def test_cpu_optimizer_on_tiny_qwen_without_downloading_weights(self):
        try:
            import torch
            from transformers import Qwen2Config, Qwen2ForCausalLM
        except ImportError:
            self.skipTest("Prueba opcional con torch y transformers")
        torch.manual_seed(1)
        config = Qwen2Config(
            vocab_size=16, hidden_size=16, intermediate_size=32, num_hidden_layers=1,
            num_attention_heads=2, num_key_value_heads=1, max_position_embeddings=16,
        )
        model = Qwen2ForCausalLM(config)
        model.requires_grad_(False)
        model.get_output_embeddings().requires_grad_(True)
        embedding = model.get_input_embeddings().weight.detach().clone()
        row = ([1, 2, 3, 4, 5, 6], [-100, -100, -100, 4, 5, 6])
        holdout = [([7, 2, 3, 4, 5, 6], row[1])]
        before = trainer._score(torch, model, holdout)
        progress = []
        trainer._fit(torch, model, [row] * 5, progress.append)
        self.assertLess(trainer._score(torch, model, holdout), before)
        self.assertEqual(len(progress), 2)
        self.assertTrue(torch.equal(embedding, model.get_input_embeddings().weight))
        with torch.no_grad():
            model.get_output_embeddings().weight.fill_(float("nan"))
        with self.assertRaisesRegex(ValueError, "no finita"):
            trainer._score(torch, model, holdout)
