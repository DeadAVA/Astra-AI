# Astra Aprendizaje

La pantalla **Aprendizaje** del servidor de Astra (`/aprendizaje`) sirve para preparar ejemplos HTML, revisarlos en dos tamaños de pantalla y entrenar adaptadores locales (QLoRA) con evaluación y reversión. Se entra con la misma clave de Astra que crea `astra usuario crear`.

## Temas: diseño, backend y bases de datos

Cada ejemplo pertenece a un tema:

| Tema | Respuesta | Cómo se valida |
| --- | --- | --- |
| Diseño web (HTML) | Documento HTML estático | Chromium sin red: capturas a 1440 y 390 px |
| Backend Python | `<razonamiento>`, `<archivo ruta>` y `<prueba ruta>` (pytest) | Pruebas en un sandbox sin red. Disponibles: FastAPI (con formularios y subida de archivos), Pydantic (con EmailStr), httpx, Flask, SQLAlchemy |
| Backend Node.js | Igual, con `*.test.mjs` (node:test) | Sandbox con Express, supertest, zod y node:sqlite |
| Bases de datos (SQL) | Archivos `.sql` y pruebas pytest con sqlite3 | Sandbox: las pruebas cargan los `.sql` y comprueban resultados |

El razonamiento forma parte de lo que aprende el adaptador: primero analiza requisitos, casos borde y decisiones, y después escribe el código y sus pruebas. Un ejemplo solo llega a **Por revisar** si sus pruebas pasan. El sandbox (bubblewrap) no tiene red ni ve la carpeta de datos ni las personales, y limita tiempo (120 s), procesos y memoria.

Al generar en local, Astra busca en **Conocimiento** la documentación relacionada con el encargo y la incluye en el prompt del generador (`qwen3-coder:30b`), para que los ejemplos sigan la documentación oficial.

Tras entrenar, el candidato resuelve una tarea reservada de cada tema (máximo tres): en código se ejecutan las pruebas aprobadas de la referencia (o las del candidato si nombró distinto sus archivos); en HTML se valida y se compara visualmente.

## Conocimiento (RAG)

La sección **Conocimiento** de `/aprendizaje` administra lo que Astra consulta:

- **Documentación oficial**: Django, FastAPI, Flask, SQLAlchemy, Pydantic, Express, Node.js, React, Next.js, TypeScript, Prisma y PostgreSQL. Se clona solo la carpeta de documentación del repositorio oficial.
- **Repositorios git** por URL https (con carpeta opcional). Para repositorios privados de GitHub define `ASTRA_GITHUB_TOKEN` (token de solo lectura) en `/etc/astra-learning.env`.
- **Sitios web**: hasta 300 páginas del mismo sitio dentro de la ruta indicada. Solo direcciones públicas.
- **Notas** escritas por una persona, o guardadas por el asistente con `guardar_conocimiento` (con tu aprobación).

Cada fragmento se indexa con FTS5 (BM25, para nombres exactos de funciones y errores) y con embeddings de `nomic-embed-text` en Ollama; la búsqueda combina ambos. El asistente consulta la base con `buscar_conocimiento` y busca en el proyecto abierto con `buscar_codigo`. **Lo que guarda Claude queda marcado como «Aportado por Claude»: se consulta, pero nunca entra en la generación de datos de entrenamiento.**

## Cómo encaja

- `astra servidor` (Node, puerto 7860) sirve el asistente, la página `/aprendizaje` y el inicio de sesión. Solo pueden entrar los usuarios listados en `ASTRA_LEARNING_USERS`.
- El trabajador `learning.service` (Python, `127.0.0.1:7861`) valida y captura los diseños, entrena y sirve el adaptador activo. El navegador nunca habla con él: el servidor de Astra reenvía solo rutas fijas con el secreto `ASTRA_LEARNING_TOKEN`.
- La sesión es una cookie HttpOnly y SameSite=Strict (Secure detrás de cloudflared). Hay límite de intentos de inicio de sesión y de escrituras, y cada operación queda en `~/.astra/aprendizaje-auditoria.log` sin el contenido de los encargos.

## Instalar en un servidor Linux

Requisitos: Linux x86-64 con systemd, Node.js 22.13 o posterior, Python 3.11 o 3.12 con venv, un controlador NVIDIA compatible con PyTorch CUDA 12.6 y Ollama. Desde una copia del repositorio:

```bash
sudo bash install-learning.sh miusuario
sudo systemctl status astra-ai astra-learning --no-pager
```

El instalador crea las cuentas de sistema `astra-ai` y `astra-learning`, compila Astra en `/opt/astra-ai`, instala el trabajador en `/opt/astra-learning`, genera el secreto compartido en `/etc/astra-ai.env` y `/etc/astra-learning.env` (sin imprimirlo) y crea el usuario de Astra `miusuario` si no existe; su clave aparece una sola vez. Después abre `http://127.0.0.1:7860/aprendizaje`, o publícalo con Cloudflare Tunnel como el resto del servidor (ver el README principal). No publiques los puertos 7861 ni 11434.

Para dar acceso a otra persona: `astra usuario crear nombre` (con `ASTRA_HOME=/var/lib/astra-ai` y la cuenta `astra-ai`), añádela a `ASTRA_LEARNING_USERS` en `/etc/astra-ai.env` separada por comas y reinicia `astra-ai`. Quitarla de esa lista corta su sesión al momento. Todas las personas autorizadas administran **la misma colección** y pueden cambiar el adaptador.

Para generar localmente descarga el modelo con `ollama pull qwen3-coder:30b`. También puedes empezar pegando HTML propio sin Ollama. El primer entrenamiento descarga la [revisión fijada de Qwen2.5-Coder-7B-Instruct](https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct/tree/c03e6d358207e414f1eca0bb1891e29f1db0e242). Reserva espacio para el modelo original, los pesos de Ollama, las capturas y los adaptadores. Una vez completada la descarga puedes definir `HF_HUB_OFFLINE=1` para usar sólo la caché de Hugging Face.

## Preparar el primer lote

1. Abre **Nuevo ejemplo** y elige HTML propio, Ollama o un proveedor configurado. Para generar en lote, marca la casilla y escribe una instrucción por línea. El botón de ideas carga encargos editables de mobiliario y diseño web según el uso seleccionado. No se envía nada hasta pulsar el botón de generación. Se admiten hasta 20 instrucciones por lote.
2. Usa un HTML corto y completo con título, meta viewport y CSS integrado. Se permiten ilustraciones SVG simples y enlaces internos. El validador bloquea scripts, recursos externos y enlaces rotos. Chromium trabaja sin red y verifica imágenes, desbordamientos horizontales y texto visible en vistas de 1440 y 390 px. Los errores permiten corregir el encargo o el código manual.
3. Revisa **Escritorio**, **Móvil** y **HTML**. Aprueba sólo los diseños que quieras usar. Los ejemplos de evaluación deben representar encargos diferentes. Se bloquean duplicados normalizados de instrucción o respuesta, pero las paráfrasis requieren revisión humana. El filtro de credenciales es heurístico. Usa sólo datos que puedas destinar al entrenamiento y evita incluir secretos.
4. El instalador activa el entrenamiento al reunir 12 ejemplos aprobados para entrenar y 3 para evaluar. Los siguientes lotes automáticos esperan otros 12 ejemplos nuevos de entrenamiento desde el último intento. Son valores iniciales para probar el flujo, sin garantía de calidad. Puedes reintentar manualmente. Durante un entrenamiento se pausa el cambio de decisiones.
5. Cada ejecución parte del modelo base. Evalúa la pérdida media por tarea reservada sobre el código de respuesta, contra el modelo base y el adaptador activo. Una pérdida menor indica que el modelo predice mejor el código de referencia. Si mejora, se genera una página de prueba con el primer encargo de evaluación y se valida su HTML. Usa **Comparar diseños** para valorar su apariencia antes de **Activar adaptador**. La activación siempre es manual. Puedes restaurar la versión anterior o desactivar el primer adaptador.

Los ejemplos, capturas, identificadores de cada lote y adaptadores quedan en `/var/lib/astra-learning/data`, fuera del directorio web. El servicio recupera la cola después de reiniciar y marca como fallido el trabajo interrumpido para evitar repetir llamadas de pago. Rechazar un ejemplo lo excluye de los próximos entrenamientos. No modifica los adaptadores ya entrenados. Para exportar sólo lo aprobado a `train.jsonl` y `eval.jsonl` elige una carpeta nueva.

```bash
cd /opt/astra-learning
sudo -u astra-learning ./venv/bin/python -m learning.export /var/lib/astra-learning/lote-01
```

## Usar la versión activa en Astra

En el equipo que ejecuta el agente o `astra servidor` (el mismo host que el trabajador), incorpora estos campos al archivo `~/.astra/config.json` del asistente y reinicia el agente. Conserva las demás preferencias. Los clientes remotos siguen conectándose al servidor del asistente.

```json
{
  "ollamaUrl": "http://127.0.0.1:7861",
  "model": "astra-local:latest",
  "numCtx": 8192
}
```

El trabajador sirve la versión activa directamente con Transformers y PEFT mediante las rutas de Ollama que usa Astra (`version`, `tags`, `show`, `chat`). Responde con un bloque al terminar. Es un modelo de texto, con hasta 8192 tokens de entrada y 2048 de salida. Las llamadas de herramientas compatibles se devuelven al cliente para su gestión normal. La inferencia local no exige clave al proceso del host. El acceso de administración sí requiere el secreto compartido. Para volver al catálogo de Ollama restaura la URL anterior, normalmente `http://127.0.0.1:11434`, y el modelo anterior. Desactivar el adaptador deja vacío el catálogo de 7861.

## Configuración del trabajador

Edita `/etc/astra-learning.env` con `sudoedit` y aplica los cambios con `sudo systemctl restart astra-learning` cuando no haya trabajos en curso. Para consultar el registro usa `sudo journalctl -u astra-learning -n 80 --no-pager`.

| Variable | Valor inicial del instalador | Efecto |
| --- | --- | --- |
| `CUDA_VISIBLE_DEVICES` | `0` | Una GPU para el entrenamiento e inferencia. Usa `1` para la segunda tarjeta. |
| `ASTRA_TRAIN_TOKENS` | `3072` | De 256 a 4096 tokens incluyendo instrucción, plantilla y respuesta. Los ejemplos de código con razonamiento y pruebas suelen necesitar 2000-3000. Un ejemplo demasiado largo detiene el lote e indica su ID para corregirlo. |
| `ASTRA_MIN_TRAIN` y `ASTRA_MIN_EVAL` | `12` y `3` | Mínimos para el primer lote. |
| `ASTRA_AUTO_TRAIN` | `1` | Con `0` sólo se entrena desde el botón. Sin instalador el valor predeterminado es `0`. |
| `ASTRA_OLLAMA_MODEL` | `qwen3-coder:30b` | Modelo local que propone ejemplos. |
| `ASTRA_OLLAMA_URL` | `http://127.0.0.1:11434` | Dirección de Ollama local. |
| `ASTRA_ALLOW_CLAUDE_TRAINING` | `0` | Claude permanece desactivado. |

El ajuste QLoRA usa NF4 de 4 bits, BF16, rango 8 en atención, una época, un ejemplo por paso y acumulación de cuatro pasos. El trabajador serializa el uso de la GPU y libera el modelo de Ollama al terminar cada generación. Otros procesos del host pueden ocupar memoria por separado. Si falta VRAM, libera la tarjeta y prueba ejemplos más cortos con un límite menor. Esta configuración requiere una prueba real de memoria en el servidor.

Para generar con Claude hace falta que tu uso de sus resultados para entrenamiento esté permitido por los [términos de Anthropic, sección D.4](https://www.anthropic.com/legal/commercial-terms). Configura únicamente en el archivo privado del trabajador `ASTRA_ALLOW_CLAUDE_TRAINING=1`, `ASTRA_ANTHROPIC_API_KEY` y, opcionalmente, `ASTRA_CLAUDE_MODEL`. El formulario pide confirmar el número de llamadas. Cada petición contiene la instrucción de diseño y las reglas fijas para el HTML. La clave no forma parte del repositorio, del conjunto de ejemplos ni de las respuestas al navegador.

## Pruebas locales

Desde la raíz, con Node.js 22.13 o posterior y un entorno virtual de Python 3.11 o 3.12. El puerto 7861 debe estar libre. La prueba de navegador levanta el trabajador y `astra servidor` con datos temporales, crea dos usuarios de Astra (uno autorizado y otro no) y un Ollama de imitación; no llama a modelos reales.

```bash
npm ci && npm run build
python -m pip install -r learning/requirements.txt
python -m playwright install --only-shell chromium
python -m unittest discover -s learning/tests -v
python -m learning.tests.browser_flow
```

Las pruebas de optimización en CPU requieren PyTorch, Transformers y PEFT. Si faltan, se omiten. La prueba de LoRA usa un Qwen diminuto inicializado al azar. La ejecución real en CUDA requiere las dependencias de `learning/requirements-gpu.txt`.
