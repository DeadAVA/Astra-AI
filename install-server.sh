#!/usr/bin/env bash
# Instala sólo el servidor de Astra AI (sin el trabajador de aprendizaje) como
# servicio systemd que arranca con el equipo. Útil cuando el host no tiene
# Python 3.11/3.12 para install-learning.sh. Reejecutarlo actualiza el código y
# conserva usuarios, historial y configuración.
set -euo pipefail
umask 022
cd "$(dirname "$0")"
if [[ $EUID != 0 || $# != 1 || ! $1 =~ ^[a-z0-9][a-z0-9_.-]{0,31}$ ]]; then
  echo "Uso: sudo bash install-server.sh usuario_de_astra" >&2
  exit 1
fi
operator=$1
app=/opt/astra-ai
app_data=/var/lib/astra-ai
server_config=/etc/astra-ai.env
for command in node npm curl runuser systemctl; do
  command -v "$command" >/dev/null || { echo "Falta $command." >&2; exit 1; }
done
node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if (major<22 || (major===22 && minor<13)) throw Error("Necesitas Node.js 22.13 o posterior")'
curl -fsS --max-time 5 http://127.0.0.1:11434/api/version >/dev/null || { echo "Ollama no responde en 127.0.0.1:11434." >&2; exit 1; }

if ! id astra-ai &>/dev/null; then
  useradd --system --user-group --home-dir "$app_data" --shell /usr/sbin/nologin astra-ai
fi
install -d -o astra-ai -g astra-ai -m 0700 "$app_data"

# Compilar con la cuenta sin privilegios.
build=$(mktemp -d /opt/astra-build.XXXXXXXX)
trap 'rm -rf -- "$build"' EXIT
install -m 0644 package.json package-lock.json tsconfig.json "$build/"
cp -R src "$build/"
chown -R astra-ai:astra-ai "$build"
(
  cd "$build"
  runuser -u astra-ai -- env HOME="$build" npm ci --include=dev --ignore-scripts --no-audit --no-fund --loglevel error
  runuser -u astra-ai -- env HOME="$build" npm run build
  runuser -u astra-ai -- env HOME="$build" npm prune --omit=dev --ignore-scripts --no-audit --no-fund --loglevel error
)

install -d -m 0755 "$app" "$app/learning/web"
install -m 0644 learning/web/* "$app/learning/web/"
install -m 0644 package.json "$app/"
rm -rf "$app/dist" "$app/node_modules"
cp -R "$build/dist" "$build/node_modules" "$app/"
chmod -R a+rX "$app"

# Skills del repositorio: globales para todos los usuarios del servidor.
# Se actualizan las que trae el repo; las creadas desde Astra no se tocan.
install -d -o astra-ai -g astra-ai -m 0700 "$app_data/skills"
for skill in skills/*/; do
  name=$(basename "$skill")
  install -d -o astra-ai -g astra-ai -m 0700 "$app_data/skills/$name"
  install -o astra-ai -g astra-ai -m 0600 "$skill"SKILL.md "$app_data/skills/$name/SKILL.md"
done

if [[ ! -f $server_config ]]; then
  printf 'ASTRA_SERVER_MODEL=qwen3-coder:30b\nASTRA_LEARNING_USERS=%s\n' "$operator" > "$server_config"
fi
chmod 600 "$server_config"

# Contexto del chat: 8192 (valor inicial) se llena con una página web y unas pocas lecturas, y el modelo
# pierde el hilo. 24576 cabe entero en 2x12 GB con qwen3-coder:30b.
config_json=$app_data/config.json
if [[ -f $config_json ]]; then
  runuser -u astra-ai -- node -e '
    const fs = require("fs"); const f = process.argv[1]; const c = JSON.parse(fs.readFileSync(f, "utf8"));
    if (!c.numCtx || c.numCtx === 8192) { c.numCtx = 24576; fs.writeFileSync(f, JSON.stringify(c, null, 2) + "\n"); }
  ' "$config_json"
else
  runuser -u astra-ai -- sh -c 'umask 077; printf "{\n  \"numCtx\": 24576\n}\n" > "$1"' sh "$config_json"
fi

install -m 0644 systemd/astra-ai.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable astra-ai.service
systemctl restart astra-ai.service
if ! curl -fsS --retry 10 --retry-connrefused --retry-delay 1 --max-time 5 http://127.0.0.1:7860/api/health >/dev/null; then
  echo "El servidor no responde. Consulta: journalctl -u astra-ai -n 50" >&2
  exit 1
fi

cd "$app"
astra_user() {
  runuser -u astra-ai -- env ASTRA_HOME="$app_data" node dist/cli.js usuario "$@"
}
if astra_user lista | awk -v user="$operator" '$1==user {found=1} END {exit !found}'; then
  echo "El usuario $operator ya existe; su clave no cambia."
else
  key=$(astra_user crear "$operator" | grep -o 'astra_[A-Za-z0-9_-]*' | head -1)
  [[ -n $key ]] || { echo "No se pudo crear el usuario $operator." >&2; exit 1; }
  # Si el operador es una cuenta de este equipo, dejar su CLI conectada al servidor.
  if home=$(getent passwd "$operator" | cut -d: -f6) && [[ -d $home ]]; then
    runuser -u "$operator" -- env KEY="$key" CFG="$home/.astra/config.json" node -e '
      const fs = require("fs"), path = require("path");
      const file = process.env.CFG;
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      let cfg = {};
      try { cfg = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
      cfg.server = "http://127.0.0.1:7860";
      cfg.apiKey = process.env.KEY;
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
      fs.chmodSync(file, 0o600);'
    echo "Clave guardada en $home/.astra/config.json (el comando astra ya usa el servidor)."
  fi
  echo
  echo "Clave de $operator (guárdala: no se vuelve a mostrar):"
  echo "  $key"
fi
echo
echo "Servidor Astra activo en http://127.0.0.1:7860 (servicio astra-ai, arranca con el equipo)."
