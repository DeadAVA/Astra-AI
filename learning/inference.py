"""Subset of Ollama used by the Astra CLI. Only the local adapter is served."""
import json
import re

from . import trainer, InputError

NAME = "astra-local:latest"
# Nombres anteriores, aceptados por compatibilidad.
ALIASES = (NAME, "astra-local", "astra-html:latest", "astra-html")


def message(text, tools):
    result = {"role": "assistant", "content": text}
    if not tools or "<tool_call>" not in text:
        return result
    allowed = {tool["function"]["name"] for tool in tools}
    calls = []
    # Require a complete, unambiguous sequence, never parse examples embedded in HTML.
    blocks = re.split(r"<tool_call>(.*?)</tool_call>", text.strip(), flags=re.S)
    if len(blocks) < 3 or any(part.strip() for part in blocks[::2]):
        return result
    for block in blocks[1::2]:
        try:
            request = json.loads(block)
        except ValueError:
            return result
        if (not isinstance(request, dict) or not isinstance(request.get("name"), str)
                or request["name"] not in allowed or not isinstance(request.get("arguments"), dict)):
            return result
        calls.append({"function": {"name": request["name"], "arguments": request["arguments"]}})
    return {"role": "assistant", "content": "", "tool_calls": calls}


def respond(path, body, adapter):
    if path == "/api/version":
        return {"version": "astra-learning/1"}
    if path == "/api/tags":
        return {"models": [{"name": NAME, "size": 0}] if adapter else []}
    if not adapter or body.get("model") not in ALIASES:
        raise InputError("Activa una versión de astra-local desde Aprendizaje.")
    if path == "/api/show":
        return {"capabilities": ["completion", "tools"]}
    messages = body.get("messages")
    tools = body.get("tools", [])
    if (not isinstance(messages, list) or not messages or any(
            not isinstance(m, dict) or m.get("role") not in ("system", "user", "assistant", "tool")
            or not isinstance(m.get("content"), str) or m.get("images") for m in messages)):
        raise InputError("Se requieren mensajes de texto.")
    if not isinstance(tools, list) or any(
            not isinstance(t, dict) or not isinstance(t.get("function"), dict)
            or not isinstance(t["function"].get("name"), str) for t in tools):
        raise InputError("Herramientas inválidas.")
    options = body.get("options", {})
    limit = options.get("num_predict", 2048) if isinstance(options, dict) else 2048
    if type(limit) is not int or limit <= 0:
        raise InputError("Límite de generación inválido.")
    text = trainer.generate(adapter, messages, tools, min(limit, 2048))
    return {"model": NAME, "message": message(text, tools), "done": True}
