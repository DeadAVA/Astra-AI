#!/usr/bin/env bash
# Instala los dos servicios locales de Astra AI en un host Linux con systemd.
set -euo pipefail
umask 022
cd "$(dirname "$0")"
if [[ $EUID != 0 || $# != 1 || ! $1 =~ ^[a-z0-9][a-z0-9_.-]{0,31}$ ]]; then
  echo "Uso: sudo bash install-learning.sh usuario_de_astra" >&2
  exit 1
fi
operator=$1
app=/opt/astra-ai
app_data=/var/lib/astra-ai
dest=/opt/astra-learning
data=/var/lib/astra-learning
config=/etc/astra-learning.env
server_config=/etc/astra-ai.env
# Opcional: ASTRA_PYTHON=/ruta/python3.12 si el sistema no trae Python 3.11/3.12,
# y ASTRA_HF_HOME=/ruta para guardar los modelos de Hugging Face en otro disco.
py_base=${ASTRA_PYTHON:-python3}
hf_home=${ASTRA_HF_HOME:-}
export PIP_NO_CACHE_DIR=1
for command in node npm git "$py_base" nvidia-smi curl runuser systemctl; do
  command -v "$command" >/dev/null || { echo "Falta $command." >&2; exit 1; }
done
node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if (major<22 || (major===22 && minor<13)) throw Error("Necesitas Node.js 22.13 o posterior")'
"$py_base" -c 'import sys; assert (3, 11) <= sys.version_info[:2] <= (3, 12), "Usa Python 3.11 o 3.12 (puedes indicarlo con ASTRA_PYTHON=...)"'
nvidia-smi --query-gpu=name,memory.total --format=csv
# Sandbox de las pruebas de código (sin red ni acceso a los datos).
command -v bwrap >/dev/null || apt-get install -y bubblewrap
for account in astra-ai astra-learning; do
  if ! id "$account" &>/dev/null; then
    useradd --system --user-group --home-dir "/var/lib/$account" --shell /usr/sbin/nologin "$account"
  fi
  install -d -o "$account" -g "$account" -m 0700 "/var/lib/$account"
done
for group in video render; do
  if getent group "$group" >/dev/null; then usermod -aG "$group" astra-learning; fi
done

# Construir con una cuenta sin privilegios. Los datos del agente se conservan aparte.
build=$(mktemp -d /opt/astra-build.XXXXXXXX)
trap 'rm -rf -- "$build"' EXIT
install -m 0644 package.json package-lock.json tsconfig.json "$build/"
cp -R src "$build/"
chown -R astra-ai:astra-ai "$build"
(
  cd "$build"
  runuser -u astra-ai -- npm ci --include=dev --ignore-scripts --no-audit --no-fund
  runuser -u astra-ai -- npm run build
  runuser -u astra-ai -- npm prune --omit=dev --ignore-scripts --no-audit --no-fund
)

install -d -m 0755 "$dest/learning"
"$py_base" -m venv "$dest/venv"
py="$dest/venv/bin/python"
"$py" -m pip install -r learning/requirements.txt
"$py" -m pip install torch==2.8.0 --index-url https://download.pytorch.org/whl/cu126
"$py" -m pip install -r learning/requirements-gpu.txt
"$py" -m playwright install-deps chromium

# Herramientas que ven las pruebas dentro del sandbox: solo lectura para el servicio.
sandbox=$dest/sandbox
"$py_base" -m venv --clear "$sandbox/venv"
"$sandbox/venv/bin/python" -m pip install -r learning/requirements-sandbox.txt
install -d -m 0755 "$sandbox/node"
install -m 0644 learning/sandbox-node/package.json learning/sandbox-node/package-lock.json "$sandbox/node/"
(cd "$sandbox/node" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel error)
chmod -R a+rX,go-w "$sandbox"

# Embeddings de la base de conocimiento.
embed_model=nomic-embed-text
if ! ollama pull "$embed_model" >/dev/null; then
  echo "Aviso: no se pudo descargar $embed_model; la búsqueda usará solo palabras clave." >&2
fi
runuser -u astra-learning -- env HOME="$data" "$py" -m playwright install --only-shell chromium

# Ubuntu 23.10+ bloquea los user namespaces sin privilegios con AppArmor y
# Chromium no puede crear su sandbox. Se permite sólo a este binario.
if [[ $(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null) == 1 ]]; then
  cat > /etc/apparmor.d/astra-learning-chromium <<APPARMOR
abi <abi/4.0>,
include <tunables/global>

profile astra-learning-chromium $data/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell flags=(unconfined) {
  userns,
  include if exists <local/astra-learning-chromium>
}
APPARMOR
  apparmor_parser -r /etc/apparmor.d/astra-learning-chromium
fi
runuser -u astra-learning -- env HOME="$data" "$py" - <<'PY'
from playwright.sync_api import sync_playwright
import torch
with sync_playwright() as pw:
    pw.chromium.launch(chromium_sandbox=True).close()
if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
    raise SystemExit("Comprueba el controlador NVIDIA y el acceso del usuario astra-learning a CUDA.")
PY

# No imprimir las claves. Las reinstalaciones conservan la configuración previa.
python3 - "$server_config" "$config" "$operator" <<'PY'
import os, re, secrets, sys
from pathlib import Path
os.umask(0o077)
server, config = map(Path, sys.argv[1:3])

def setting(path, name):
    if not path.exists():
        return None
    match = re.search(r"^" + name + r"=(.*)$", path.read_text(), re.M)
    return match[1].strip() if match else None

token = setting(config, "ASTRA_LEARNING_TOKEN") or setting(server, "ASTRA_LEARNING_TOKEN") or secrets.token_hex(32)
if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", token):
    raise SystemExit("Formato inválido de ASTRA_LEARNING_TOKEN.")
for path in (server, config):
    if setting(path, "ASTRA_LEARNING_TOKEN") not in (None, token):
        raise SystemExit("Los secretos existentes difieren. Corrígelos antes de instalar.")
users = setting(server, "ASTRA_LEARNING_USERS")
if users is not None and sys.argv[3] not in [item.strip() for item in users.split(",")]:
    raise SystemExit("Añade el operador a ASTRA_LEARNING_USERS en /etc/astra-ai.env antes de reinstalar.")
if not server.exists():
    server.write_text("ASTRA_SERVER_MODEL=qwen3-coder:30b\n")
if not config.exists():
    config.write_text("""ASTRA_LEARNING_DIR=/var/lib/astra-learning/data
ASTRA_AUTO_TRAIN=1
ASTRA_MIN_TRAIN=12
ASTRA_MIN_EVAL=3
ASTRA_TRAIN_TOKENS=3072
CUDA_VISIBLE_DEVICES=0
ASTRA_OLLAMA_MODEL=qwen3-coder:30b
ASTRA_ALLOW_CLAUDE_TRAINING=0
""")
# 1536 era el valor inicial anterior: los ejemplos de código con razonamiento y pruebas necesitan más.
if setting(config, "ASTRA_TRAIN_TOKENS") == "1536":
    config.write_text(re.sub(r"^ASTRA_TRAIN_TOKENS=1536$", "ASTRA_TRAIN_TOKENS=3072", config.read_text(), flags=re.M))
for path in (server, config):
    path.chmod(0o600)
    if not setting(path, "ASTRA_LEARNING_TOKEN"):
        with path.open("a") as f:
            f.write("\nASTRA_LEARNING_TOKEN=" + token + "\n")
if users is None:
    with server.open("a") as f:
        f.write("ASTRA_LEARNING_USERS=" + sys.argv[3] + "\n")
PY
install -d -m 0755 "$app/learning/web"
install -m 0644 learning/web/* "$app/learning/web/"
install -m 0644 package.json "$app/"
cp -R "$build/dist" "$build/node_modules" "$app/"
install -m 0644 learning/*.py "$dest/learning/"
# Comprobar que el sandbox funciona con la cuenta del servicio antes de arrancarlo.
runuser -u astra-learning -- env HOME="$data" PYTHONPATH="$dest" "$py" - <<'PY'
from learning import sandbox
result = sandbox.run_tests("pytest", [("m.py", "def f():\n    return 2\n")],
                           [("test_m.py", "from m import f\n\ndef test_f():\n    assert f() == 2\n")])
assert result["passed"] == 1, result
result = sandbox.run_tests("node", [("m.mjs", "export const f = () => 2;\n")],
                           [("m.test.mjs", "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n"
                             "import { f } from './m.mjs';\ntest('f', () => assert.equal(f(), 2));\n")])
assert result["passed"] == 1, result
print("Sandbox de pruebas: OK")
PY
install -m 0644 systemd/astra-{ai,learning}.service /etc/systemd/system/
dropin=/etc/systemd/system/astra-learning.service.d/almacenamiento.conf
if [[ -n $hf_home || $py_base == /* ]]; then
  install -d -m 0755 "$(dirname "$dropin")"
  {
    echo "[Unit]"
    [[ $py_base == /* ]] && echo "RequiresMountsFor=$(dirname "$(dirname "$py_base")")"
    [[ -n $hf_home ]] && echo "RequiresMountsFor=$hf_home"
    echo
    echo "[Service]"
    if [[ -n $hf_home ]]; then
      install -d -o astra-learning -g astra-learning -m 0700 "$hf_home"
      echo "ReadWritePaths=$hf_home"
      echo "Environment=HF_HOME=$hf_home"
    fi
  } > "$dropin"
else
  rm -f "$dropin"
fi
systemctl daemon-reload
systemctl enable astra-ai.service astra-learning.service
systemctl restart astra-learning.service astra-ai.service
for endpoint in 7861/api/version 7860/api/health; do
  if ! curl -fsS --retry 10 --retry-connrefused --retry-delay 1 --max-time 5 "http://127.0.0.1:$endpoint" >/dev/null; then
    echo "Comprueba Ollama y consulta journalctl -u astra-ai -u astra-learning." >&2
    exit 1
  fi
done

cd "$app"
astra_user() {
  runuser -u astra-ai -- env ASTRA_HOME="$app_data" node dist/cli.js usuario "$@"
}
if ! astra_user lista | awk -v user="$operator" '$1==user {found=1} END {exit !found}'; then
  astra_user crear "$operator"
fi
echo "Abre http://127.0.0.1:7860/aprendizaje con la clave de Astra de $operator."
