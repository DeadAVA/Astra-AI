"""QLoRA on one visible GPU. The worker serializes train, generate and release."""

import gc
import json
import math
import os
from pathlib import Path
import random
import sys
from typing import Callable

from . import InputError


MODEL = "Qwen/Qwen2.5-Coder-7B-Instruct"
REVISION = "c03e6d358207e414f1eca0bb1891e29f1db0e242"
SEED = 42
_loaded = None


def release():
    """Drop the one cached inference model before another version or a training job."""
    global _loaded
    _loaded = None
    gc.collect()
    torch = sys.modules.get("torch")
    if torch and torch.cuda.is_initialized():
        torch.cuda.empty_cache()


def _runtime():
    try:
        import torch
        import peft
        import transformers
        import bitsandbytes  # noqa: F401
    except ImportError as exc:
        raise InputError("Instala las dependencias de learning/requirements-gpu.txt.") from exc
    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
        raise InputError("Se necesita PyTorch con CUDA y una GPU compatible con BF16.")
    return torch, peft, transformers


def _tokenizer(hf):
    return hf.AutoTokenizer.from_pretrained(MODEL, revision=REVISION, trust_remote_code=False)


def _base(torch, hf):
    quantization = hf.BitsAndBytesConfig(
        load_in_4bit=True, bnb_4bit_quant_type="nf4",
        bnb_4bit_use_double_quant=True, bnb_4bit_compute_dtype=torch.bfloat16,
    )
    return hf.AutoModelForCausalLM.from_pretrained(
        MODEL, revision=REVISION, trust_remote_code=False, use_safetensors=True,
        dtype=torch.bfloat16, quantization_config=quantization,
        attn_implementation="sdpa", device_map={"": 0},
    )


def check_adapter(directory):
    config = json.loads((directory / "adapter_config.json").read_text(encoding="utf-8"))
    if (config.get("base_model_name_or_path") != MODEL or config.get("revision") != REVISION
            or config.get("peft_type") != "LORA"
            or not (directory / "adapter_model.safetensors").is_file()):
        raise InputError("Adaptador incompleto o incompatible con la revisión del modelo base.")


def _encode(tokenizer, row, limit):
    key = row.get("id", "?")
    question = row["prompt"]
    answer = row["answer"]
    for text in (question, answer):
        if not text.strip() or any(token in text for token in tokenizer.all_special_tokens):
            raise InputError(f"El ejemplo {key} está vacío o contiene tokens de control.")
    messages = [{"role": "user", "content": question}]
    if row.get("system"):
        messages.insert(0, {"role": "system", "content": row["system"]})
    prefix = tokenizer.apply_chat_template(messages, tokenize=True, add_generation_prompt=True)
    # Tokenize the continuation separately so BPE cannot merge the boundary with
    # the assistant header. Keep EOS supervised, including for single-token answers.
    target = tokenizer.encode(answer, add_special_tokens=False) + [tokenizer.eos_token_id]
    length = len(prefix) + len(target)
    if length > limit:
        raise InputError(f"Ejemplo {key} de {length} tokens. Reduce su longitud a {limit} o menos.")
    return prefix + target, [-100] * len(prefix) + target


def _loss(torch, model, row):
    tokens, labels = row
    kwargs = {
        "input_ids": torch.tensor([tokens], device=model.device),
        "labels": torch.tensor([labels], device=model.device),
    }
    with torch.autocast("cuda", dtype=torch.bfloat16, enabled=model.device.type == "cuda"):
        loss = model(**kwargs, use_cache=False).loss
    if not torch.isfinite(loss).item():
        raise InputError("Pérdida no finita. Se canceló el entrenamiento.")
    return loss


def _score(torch, model, holdout):
    # Every held-out task gets equal weight, regardless of the length of its answer.
    model.eval()
    with torch.no_grad():
        return math.fsum(_loss(torch, model, row).item() for row in holdout) / len(holdout)


def _fit(torch, model, rows, report):
    trainable = [p for p in model.parameters() if p.requires_grad]
    optimizer = torch.optim.AdamW(trainable, lr=1e-4, weight_decay=0)
    model.train()
    random.Random(SEED).shuffle(rows)
    for offset in range(0, len(rows), 4):
        batch = rows[offset:offset + 4]
        optimizer.zero_grad(set_to_none=True)
        for row in batch:
            (_loss(torch, model, row) / len(batch)).backward()
        torch.nn.utils.clip_grad_norm_(trainable, 1.0, error_if_nonfinite=True)
        optimizer.step()
        report(f"Entrenando · {offset + len(batch)}/{len(rows)}")
    optimizer.zero_grad(set_to_none=True)


def train(train_rows, eval_rows, output_dir: Path, active_dir: Path | None,
          report: Callable[[str], None]) -> dict:
    if not train_rows or not eval_rows:
        raise InputError("Se necesitan ejemplos para entrenamiento y evaluación.")
    if output_dir.exists() and any(output_dir.iterdir()):
        raise InputError("Cada entrenamiento necesita una carpeta nueva.")
    if active_dir is not None:
        check_adapter(active_dir)
    limit = int(os.environ.get("ASTRA_TRAIN_TOKENS", "1536"))
    if not 256 <= limit <= 4096:
        raise InputError("ASTRA_TRAIN_TOKENS debe estar entre 256 y 4096.")
    release()
    try:
        return _run(train_rows, eval_rows, output_dir, active_dir, limit, report)
    finally:
        release()


def _run(train_rows, eval_rows, output_dir, active_dir, limit, report):
    report("Preparando ejemplos")
    torch, peft, hf = _runtime()
    torch.manual_seed(SEED)
    tokenizer = _tokenizer(hf)
    rows = [_encode(tokenizer, r, limit) for r in train_rows]
    holdout = [_encode(tokenizer, r, limit) for r in eval_rows]
    report("Cargando modelo base en 4 bits")
    base = _base(torch, hf)
    base.config.use_cache = False
    peft.prepare_model_for_kbit_training(base, gradient_checkpointing_kwargs={"use_reentrant": False})
    # PEFT upcasts unquantized parameters. Qwen has a large, untied vocabulary.
    # Keep its frozen embedding and output head in BF16 to save ~2 GiB.
    if base.device.type == "cuda":
        base.get_input_embeddings().to(dtype=torch.bfloat16)
        base.get_output_embeddings().to(dtype=torch.bfloat16)
    config = peft.LoraConfig(
        task_type="CAUSAL_LM", r=8, lora_alpha=16, lora_dropout=0.05,
        target_modules=["q_proj", "k_proj", "v_proj", "o_proj"],
    )
    model = peft.get_peft_model(base, config, revision=REVISION)
    report("Evaluando modelo base")
    with model.disable_adapter():
        base_loss = _score(torch, model, holdout)
    _fit(torch, model, rows, report)
    report("Evaluando candidato")
    candidate_loss = _score(torch, model, holdout)
    active_loss = None
    if active_dir is not None:
        report("Evaluando versión activa")
        model.load_adapter(str(active_dir), adapter_name="previous", local_files_only=True)
        model.set_adapter("previous")
        active_loss = _score(torch, model, holdout)
        model.set_adapter("default")

    model.save_pretrained(str(output_dir), selected_adapters=["default"],
                          safe_serialization=True, save_embedding_layers=False)
    check_adapter(output_dir)
    return dict(base_loss=base_loss, candidate_loss=candidate_loss, active_loss=active_loss,
                model=MODEL, revision=REVISION, train_count=len(rows), eval_count=len(holdout),
                token_limit=limit)


def generate(adapter_dir: Path, messages: list[dict], tools: list[dict], max_tokens: int) -> str:
    """Return Qwen text, preserving any <tool_call> blocks for the API layer."""
    global _loaded
    if not messages or any(m.get("images") for m in messages):
        raise InputError("Este modelo requiere una conversación de texto sin imágenes.")
    if max_tokens < 1:
        raise InputError("El número de tokens de salida debe ser positivo.")
    torch, peft, hf = _runtime()
    if _loaded is None or _loaded[0] != adapter_dir:
        release()
        check_adapter(adapter_dir)
        tokenizer = _tokenizer(hf)
        base = _base(torch, hf)
        model = peft.PeftModel.from_pretrained(base, str(adapter_dir), local_files_only=True)
        _loaded = (adapter_dir, tokenizer, model.eval())
    _, tokenizer, model = _loaded
    inputs = tokenizer.apply_chat_template(
        messages, tools=tools or None, tokenize=True, add_generation_prompt=True,
        return_tensors="pt", return_dict=True,
    )
    length = inputs["input_ids"].shape[1]
    if length > 8192:
        raise InputError("La conversación supera 8192 tokens. Reduce el contexto o inicia otra.")
    with torch.inference_mode():
        result = model.generate(
            **inputs.to(model.device), max_new_tokens=min(2048, max_tokens),
            do_sample=False, use_cache=True, pad_token_id=tokenizer.pad_token_id,
        )
    return tokenizer.decode(result[0, length:], skip_special_tokens=True)
