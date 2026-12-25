# Astra

Asistente de programación local para la terminal. Usa modelos de Ollama en tu propia PC: lee y edita los archivos de tu proyecto, ejecuta comandos con tu aprobación, guarda el historial y recuerda tus preferencias.

## Requisitos

- Node.js 22.13 o más reciente. Usa el SQLite integrado en Node, así que no tiene dependencias en tiempo de ejecución.
- Ollama abierto, con un modelo que admita herramientas (por ejemplo `qwen3:8b` o `qwen3-coder:30b`).

## Instalación

```sh
npm install
npm run build
npm link        # deja disponible el comando "astra" en cualquier carpeta
```

En Windows con la política de PowerShell `AllSigned`, borra el `astra.ps1` que crea `npm link` (en la carpeta de `npm prefix -g`) para que PowerShell use `astra.cmd`.

## Uso

```sh
cd mi-proyecto
astra                     # conversación nueva
astra -c                  # seguir con la última conversación de este proyecto
astra -m qwen3-coder:30b  # elegir otro modelo
astra -u maria            # otro perfil: historial y memorias separados
astra --ctx 16384         # más contexto (usa más memoria de la GPU)
```

Dentro de Astra:

| Comando | Qué hace |
| --- | --- |
| `/nueva` | Empieza una conversación nueva |
| `/historial`, `/abrir <n>` | Lista las conversaciones del proyecto y retoma una |
| `/memoria` | Muestra lo que Astra recuerda |
| `/recordar [-g] <texto>` | Guarda una preferencia del proyecto (`-g`: global) |
| `/olvidar <n>` | Borra una memoria |
| `/modelo [nombre]`, `/modelos` | Muestra o cambia el modelo; lista los instalados |
| `/esfuerzo [nivel]` | Esfuerzo: `bajo`, `medio`, `alto` o `max` (también `astra -e max`) |
| `/pensar`, `/verpensar` | Activa o desactiva el razonamiento; lo muestra completo o compacto (en vivo y una línea `✻ Pensó Ns`) |
| `/razonamiento` | Muestra completo lo que pensó en las últimas respuestas |
| `/salir` | Sale (también Ctrl+C dos veces) |

## Servidor (varias personas)

Una PC con GPU sirve el modelo, el historial y las memorias; cada persona usa Astra en su PC y las herramientas (leer, editar, ejecutar) corren **en su PC**, sobre sus archivos. El servidor nunca toca los archivos de nadie.

En la PC servidor:

```sh
astra usuario crear maria     # muestra su clave una sola vez
astra servidor                # escucha en 127.0.0.1:7860 (cámbialo con --puerto)
```

Publicarlo con Cloudflare Tunnel (en el `config.yml` de cloudflared):

```yaml
ingress:
  - hostname: ia.astra.us.kg
    service: http://localhost:7860
  # … tus otras reglas …
  - service: http_status:404
```

```sh
cloudflared tunnel route dns <nombre-del-túnel> ia.astra.us.kg
```

En la PC de cada persona, `~/.astra/config.json`:

```json
{ "server": "https://ia.astra.us.kg", "apiKey": "astra_…" }
```

O sin tocar la configuración: `astra --servidor https://ia.astra.us.kg --clave astra_…`. Con `--local` se ignora el servidor.

- Solo se guarda el hash de cada clave. `astra usuario borrar maria` le quita el acceso al momento.
- Mientras el modelo piensa, el servidor manda una señal cada 15 s para que Cloudflare no corte la conexión.
- Ollama sigue escuchando solo en localhost: desde internet solo se llega al servidor Astra, que exige clave.

### Aprendizaje (diseños HTML y QLoRA)

El servidor también ofrece la pantalla `/aprendizaje` para preparar ejemplos de diseño HTML, backend (Python y Node.js) y bases de datos (SQL) con razonamiento y pruebas que se ejecutan en un sandbox, administrar una base de conocimiento (documentación oficial, tus repositorios y notas) que Astra consulta con `buscar_conocimiento`, y entrenar adaptadores locales con evaluación y reversión. Se entra con la clave de Astra; solo pueden los usuarios de `ASTRA_LEARNING_USERS`. Necesita el trabajador de Python de [learning/](learning/README.md), que se instala con `sudo bash install-learning.sh <usuario>` en un servidor Linux con GPU NVIDIA.

## Skills

Una skill es una carpeta con un `SKILL.md` (nombre, descripción e instrucciones):

```text
~/.astra/skills/<nombre>/SKILL.md            globales (en el servidor: para todos sus usuarios)
<proyecto>/.astra/skills/<nombre>/SKILL.md   solo de ese proyecto
```

- Pídele a Astra *"créame una skill para…"*: te muestra el archivo y lo guarda si lo apruebas.
- La carpeta [skills/](skills/) trae skills de diseño web (`diseno-web`, `html-semantico`, `css-moderno`, `bootstrap-5`, `react-ui`). Cópialas a `~/.astra/skills/` en tu PC o, en el servidor, a `/var/lib/astra-ai/skills/` (dueño `astra-ai`) para todos sus usuarios.
- `/skills` las lista; `/<nombre> [detalles]` usa una. El modelo también las carga solo cuando encajan.

## Memoria a largo plazo

Cada mensaje se guarda al momento en `astra.db`: tras apagar la PC, `astra -c` (o el historial de la extensión) retoma la conversación. Cuando el contexto se llena, Astra **resume** la parte antigua (conservando nombres y textos exactos) y guarda el resumen, en vez de olvidarla. En VS Code, las pestañas de Astra se restauran con su conversación al reabrir.

Para que el servidor arranque solo al iniciar sesión en Windows: `astra servidor --al-iniciar` (se quita con `--quitar-inicio`).

## Modos, deshacer y más

- **Modos de permiso** (`/permisos` o Shift+Tab en la terminal; botón en VS Code): 📋 plan (solo investiga y propone), 🔒 pedir permiso, ✎ aceptar ediciones, ⚡ automático (solo pregunta lo arriesgado).
- **`/deshacer`**: devuelve los archivos a como estaban antes del último mensaje (se puede repetir).
- **`@archivo`** en un mensaje lo adjunta; en VS Code también ＋ (selección, archivo abierto o cualquiera) y **Ctrl+V con imágenes** para modelos con visión.
- **Lista de tareas** (`todo_write`) y **subagente explorador** (`explore`) que investiga con herramientas de solo lectura.
- **Hooks** por proyecto en `.astra/hooks.json`, por ejemplo `{ "despuesDeEditar": "npm test" }`. Pasan por la misma aprobación que cualquier comando.
- **`/deshacer`** guarda los puntos en disco (`~/.astra/checkpoints/`): funciona aunque cierres Astra o apagues la PC (últimos 50 mensajes con cambios).
- **Modelos pequeños**: Astra detecta cuando el modelo repite la misma llamada, le pide avanzar y, si sigue dando vueltas o se le acaban los pasos, le quita las herramientas para que responda. `/modelos` y el selector de VS Code dicen para qué sirve cada modelo.
- **Caché**: las instrucciones del sistema se mantienen idénticas durante la conversación para que Ollama reutilice lo ya procesado (la línea de estadísticas muestra "contexto leído en N ms (caché ✓)").

## MCP (servicios externos)

Astra se conecta a servidores MCP con el mismo formato que Claude, en `~/.astra/mcp.json` (todos tus proyectos) o `.astra/mcp.json` (un proyecto):

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "…" }
    }
  }
}
```

- `envFromCommand` obtiene secretos al arrancar sin guardarlos en archivos, por ejemplo `{ "GITHUB_PERSONAL_ACCESS_TOKEN": "gh auth token" }`.
- **Pocas herramientas**: con 8k de contexto, limita cada servidor a lo esencial (en GitHub, `--tools get_me,search_repositories,…`). Astra compacta las definiciones; si aun así no caben, las ofrece "diferidas" (los modelos chicos las usan peor).
- Para MCP usa **qwen3-coder:30b**: qwen3:8b tiende a inventar datos en vez de llamar a las herramientas.
- Los servidores MCP corren **en la PC de quien usa Astra** (también con servidor Astra o en VS Code), con sus propias credenciales.
- Cada herramienta pide aprobación. En modo automático solo se aprueban solas las que el servidor marca como de solo lectura; en modo plan, solo esas se permiten.
- `/mcp` muestra los servidores conectados y sus herramientas.

## Web y navegador

- **`web_fetch`**: descarga una página y da una revisión rápida (título, descripción, H1, imágenes sin `alt`, versión móvil), sus enlaces y su texto. Ejemplo: "Revisa `https://ejemplo.com/` y dime qué mejorarías".
- **`browser`**: controla Chrome o Edge en una ventana visible (abrir, leer, clic, escribir, desplazarse, volver, capturas) para páginas con JavaScript o formularios. Usa un perfil propio en `~/.astra/navegador`, sin tus contraseñas ni sesiones. Pide aprobación antes de pulsar botones o escribir.
- Para que Astra **vea** las capturas hace falta un modelo con visión, por ejemplo `qwen3-vl:8b`.

### Extensión de Chrome (navegar en tu Chrome)

Con la extensión de la carpeta `chrome/`, Astra navega en **tu** Chrome, en pestañas del grupo morado "Astra" (como Claude in Chrome). Sin ella, usa la ventana propia.

1. Abre `chrome://extensions`, activa **Modo de desarrollador** y pulsa **Cargar descomprimida**.
2. Elige la carpeta `D:\Astra\chrome`.
3. Con Astra abierto (terminal o VS Code), la extensión se conecta sola a `127.0.0.1:7870`. Su ícono muestra el estado.

Como usa tus sesiones abiertas, Astra pide permiso la primera vez que abre cada sitio, además de antes de pulsar botones o escribir. El puente solo acepta conexiones de extensiones de Chrome, no de páginas web.

## Seguridad

- Solo trabaja dentro del proyecto: la carpeta más cercana con `.git` o `ASTRA.md`, o la carpeta actual. Nunca toma tu carpeta personal como proyecto.
- Cada edición muestra un diff y pide aprobación; cada comando y cada memoria también. Responder `t` aprueba ese tipo de acción para el resto de la sesión.
- Al rechazar puedes explicar qué prefieres: el modelo recibe tu explicación.
- Ctrl+C interrumpe la respuesta o el comando en curso.

## Memoria

- Lo que guardas con `/recordar`, o lo que el modelo propone guardar cuando lo corriges (siempre con tu aprobación), se incluye en cada conversación.
- Las memorias son **globales** (todos tus proyectos) o **de un proyecto**, y están separadas por usuario.
- Un archivo `ASTRA.md` en la raíz del proyecto se incluye siempre: úsalo para las convenciones del proyecto.

## Configuración

`~/.astra/config.json` se crea la primera vez (la carpeta se cambia con la variable `ASTRA_HOME`). Ahí también está `astra.db`, con el historial y las memorias.

| Clave | Por defecto | Qué controla |
| --- | --- | --- |
| `model` | `qwen3:8b` | Modelo de Ollama |
| `numCtx` | `8192` | Tokens de contexto: más contexto, más memoria |
| `think` | `true` | Razonamiento en los modelos que lo admiten (más lento, suele ser mejor) |
| `showThinking` | `false` | Mostrar el razonamiento en vez de solo "pensando…" |
| `effort` | `medio` | Esfuerzo por defecto: `bajo`, `medio`, `alto` o `max` |
| `keepAlive` | `30m` | Cuánto tiempo sigue cargado el modelo tras el último mensaje |
| `ollamaUrl` | `http://localhost:11434` | Dónde está Ollama |
| `user` | tu usuario de Windows | Perfil por defecto |

## Modelos probados

Medido en una RTX 3060 Ti (8 GB) con 32 GB de RAM:

| Modelo | Velocidad | Notas |
| --- | --- | --- |
| `qwen3:8b` | ~65 tokens/s | Cabe entero en la GPU y carga rápido. Razona antes de cada paso. Comete más errores en las ediciones. |
| `qwen3-vl:8b` | ~24 tokens/s | Ve imágenes: el único de la lista que puede comentar capturas del navegador. |
| `qwen3-coder:30b` | ~39 tokens/s | MoE (solo ~3B parámetros activos): 68 % CPU / 32 % GPU. Primera carga de unos 3 min. Mejor en código. |

## Modelos en la nube (Ollama Cloud)

Mientras no haya más hardware, Astra puede usar modelos enormes que corren en los servidores de Ollama, sin cambiar nada más:

1. `ollama signin` (una vez, en la PC donde corre el modelo: la tuya o la del servidor) y elige un plan en ollama.com.
2. `astra -m glm-5.3:cloud`, o elige un modelo marcado "nube" en `/modelos` o en el selector de VS Code.

- Funcionan las herramientas, MCP, el navegador y el servidor igual que con los modelos locales.
- Usan `cloudNumCtx` (32.768 por defecto) en vez de `numCtx`: no dependen de tu GPU, pero más contexto = más tokens cobrados.
- La lista que ofrece Astra se cambia con `cloudModels` en `~/.astra/config.json`.
- Tus mensajes y archivos leídos salen de tu PC hacia Ollama (dice no registrarlos ni entrenar con ellos).

## Claude (API de Anthropic)

Con la variable de entorno **`ASTRA_ANTHROPIC_API_KEY`** definida en la PC donde corre el modelo (la tuya, o la del servidor), aparecen `claude-haiku-5-5`, `claude-sonnet-5-5` y `claude-opus-5-5` en `/modelos` y en el selector. Se usa un nombre propio, y no `ANTHROPIC_API_KEY`, para no interferir con Claude Code.

- Herramientas, MCP, navegador, skills y servidor funcionan igual. El esfuerzo de Astra (bajo/medio/alto/max) se traduce al de Claude.
- Caché de prompts activada; las estadísticas muestran el porcentaje en caché y el **costo estimado** de cada mensaje.
- Razonamiento adaptativo; solo se reenvía el del turno actual, con `drop_block` para que recortes y resúmenes nunca causen errores.
- Sonnet y Opus usan el respaldo automático de Anthropic si un filtro de seguridad rechaza la petición.
- Precios por millón de tokens (entrada/salida): Haiku 5.5 $0.10/$0.50 · Sonnet 5.5 $2/$10 · Opus 5.5 $4/$20.

### Comparación medida (noviembre de 2026)

Tres tareas reales con verificación automática: listar los repositorios de GitHub del usuario (¿son reales?), arreglar código hasta que pasen las pruebas, y crear un MVP de rediseño en HTML (¿las imágenes existen?).

| Modelo | GitHub | Arreglar código | MVP | Notas |
| --- | --- | --- | --- | --- |
| `glm-5.3:cloud` | ✅ reales (5 s) | ✅ (5 s) | ✅ 16/17 imágenes reales (2 min) | El más rápido; muy buen diseño |
| `kimi-k3.1-pro:cloud` | ✅ reales (15 s) | ✅ (21 s) | ✅ 18/19 imágenes reales (9 min) | El mejor diseño; lento; ve imágenes |
| `deepseek-v4-pro:cloud` | ✅ reales (22 s) | ✅ (7 s) | ✅ 13/13 imágenes reales (5 min) | Bueno; algunas fotos en la categoría equivocada |
| `qwen3-coder:30b` (local) | ❌ repos de otra persona | ✅ (30 s) | ❌ inventa el negocio y las imágenes | Gratis y privado: solo para código simple |

## Estructura

```text
src/
  cli.ts          entrada: opciones, comprobaciones y bucle principal
  agent.ts        bucle modelo ⇄ herramientas, aprobaciones y ajuste del contexto
  ollama.ts       cliente de la API de Ollama (streaming y herramientas)
  db.ts           SQLite: conversaciones, mensajes y memorias
  prompt.ts       prompt del sistema: entorno, reglas, ASTRA.md y memorias
  commands.ts     comandos con /
  config.ts       configuración (~/.astra/config.json)
  project.ts      detección de la raíz del proyecto
  tools/          read_file, list_dir, find_files, search, edit_file, write_file, run_command, remember
  ui/             terminal, colores y diffs
  server.ts       astra servidor: sesiones con clave, SSE y herramientas en la PC de cada persona
  learning.ts     pantalla /aprendizaje: inicio de sesión con clave de Astra y proxy al trabajador
learning/         trabajador Python: validación, capturas, QLoRA, evaluación y página web
vscode/           extensión de VS Code
chrome/           extensión de Chrome (grupo de pestañas de Astra)
systemd/          servicios astra-ai y astra-learning
```

## Desarrollo

```sh
npm run dev     # recompila al guardar (tsc --watch)
npm run build
```
