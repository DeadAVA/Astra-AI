(function learningPage() {
  'use strict';

  const $ = id => document.getElementById(id);
  const esc = value => String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
  const status = {
    queued: 'En cola', running: 'En proceso', failed: 'Con errores',
    pending: 'Por revisar', approved: 'Aprobado', rejected: 'Rechazado',
    ready: 'Evaluado', worse: 'Sin mejora'
  };
  const provider = { manual: 'Propio', ollama: 'Ollama local', claude: 'Claude en la nube' };
  const origin = { local: 'Documentación', user: 'Nota', claude: 'Aportado por Claude' };
  const sourceStatus = { queued: 'En cola', running: 'Indexando', ready: 'Listo', failed: 'Con errores' };
  const kindLabel = { git: 'Repositorio', web: 'Sitio web', note: 'Nota' };
  const formats = {
    html: ['Código HTML', '<!doctype html>…',
      'Usa un documento HTML breve con título, meta viewport y CSS integrado. Solo enlaces internos. Evita scripts, formularios y recursos externos.'],
    python: ['Solución con pruebas', '<razonamiento>\n…\n</razonamiento>\n<archivo ruta="app.py">\n…\n</archivo>\n<prueba ruta="test_app.py">\n…\n</prueba>',
      'Formato: <razonamiento>, uno o más <archivo ruta="…"> y <prueba ruta="test_….py"> con pytest. Disponibles: fastapi, pydantic, httpx, flask, sqlalchemy. Las pruebas se ejecutan en un sandbox sin red.'],
    node: ['Solución con pruebas', '<razonamiento>\n…\n</razonamiento>\n<archivo ruta="app.mjs">\n…\n</archivo>\n<prueba ruta="app.test.mjs">\n…\n</prueba>',
      'Formato: <razonamiento>, uno o más <archivo ruta="…"> y <prueba ruta="….test.mjs"> con node:test. Disponibles: express, supertest, zod y node:sqlite. Sin red.'],
    sql: ['Solución con pruebas', '<razonamiento>\n…\n</razonamiento>\n<archivo ruta="schema.sql">\n…\n</archivo>\n<prueba ruta="test_schema.py">\n…\n</prueba>',
      'Formato: <razonamiento>, archivos .sql y <prueba ruta="test_….py"> con pytest y sqlite3 que carguen los .sql y verifiquen resultados.']
  };
  const split = { train: 'Entrenamiento', eval: 'Evaluación' };
  const briefs = {
      html: {
      train: [
        'Diseña una portada editorial para muebles de madera con titular serif, ilustración geométrica y enlace al catálogo.',
        'Simplifica un pie de página verde bosque con cuatro grupos de enlaces internos y contacto visible en móvil.',
        'Crea una sección de proyectos al aire libre con tres ilustraciones SVG de pérgolas y títulos fuera de cada imagen.',
        'Compara cedro y secuoya en una tabla adaptable con una breve guía de cuidados, sin cifras comerciales.',
        'Presenta el proceso artesanal de ensamblar un banco en tres pasos numerados, con un detalle visual por paso.',
        'Diseña una colección de mesas para terraza con tarjetas asimétricas, tonos arcilla y tipografía de revista.',
        'Crea una guía de mantenimiento para mobiliario exterior con preguntas desplegables accesibles usando details.',
        'Organiza tres historias de jardines en una retícula que se convierta en una columna en móvil. Sin testimonios ficticios.',
        'Crea una guía de acabados con muestras de color en CSS y una recomendación breve al lado de cada tono.',
        'Diseña una sección de servicio al cliente para elegir entre cuidados, montaje y pedidos, con anclas internas.',
        'Crea una ficha minimalista de una silla de jardín con dibujo lineal SVG, materiales y una llamada a ver los detalles.',
        'Presenta una guía de entrega en tres fases con una línea de tiempo horizontal que cambie a vertical en móvil.'
      ],
      eval: [
        'Rediseña el cierre de una página de pabellones. Integra proyectos destacados, opiniones y contacto con una sola acción principal. Usa verde oscuro y marfil.',
        'Crea una página editorial sobre restauración forestal con un bosque SVG, dos capítulos y una cita destacada sin atribución ficticia.',
        'Diseña el selector de espacios de un catálogo de exterior. Distingue patio pequeño, jardín y azotea con plantas esquemáticas y enlaces a sugerencias.'
      ]
    },
    python: {
      train: [
        'Crea una API con FastAPI para gestionar tareas (crear, listar, completar) guardadas en memoria, con validación Pydantic y errores 404 claros.',
        'Implementa con SQLAlchemy y SQLite un repositorio de clientes con alta, búsqueda por correo y baja lógica, con correo único.',
        'Escribe un endpoint de FastAPI que pagine resultados con limit y offset, valide los rangos y devuelva el total.',
        'Crea un middleware de Flask que limite a 5 peticiones por minuto por IP en memoria y responda 429 con la cabecera Retry-After.',
        'Implementa tokens firmados con hmac de la biblioteca estándar en FastAPI: emitir, verificar la expiración y rechazar firmas alteradas.',
        'Crea un importador de un CSV de productos que valide cada fila con Pydantic y reporte las filas con errores sin detener la importación.',
        'Diseña una cola de trabajos en SQLite con reintentos y estados (pendiente, en curso, fallido, hecho) en la que dos trabajadores no tomen el mismo trabajo.',
        'Implementa una caché LRU con tiempo de expiración para una función costosa, con pruebas de expiración y desalojo.'
      ],
      eval: [
        'Crea una API de reservas con FastAPI que impida reservar dos veces el mismo horario y devuelva 409 en el conflicto.',
        'Implementa con SQLAlchemy un modelo de pedidos con líneas y calcula el total con descuentos por volumen.',
        'Escribe un endpoint de Flask que reciba un texto, rechace los mayores de 1 MB y devuelva el conteo de palabras.'
      ]
    },
    node: {
      train: [
        'Crea una API REST con Express para notas (CRUD) en memoria, con validación zod y errores 400 y 404 en JSON.',
        'Implementa un middleware de Express que mida el tiempo de cada petición y añada la cabecera X-Response-Time.',
        'Crea con node:sqlite un repositorio de usuarios con correo único y una consulta paginada ordenada por fecha.',
        'Implementa un manejo centralizado de errores en Express para rutas async, con códigos según el tipo de error.',
        'Crea un endpoint de Express que acepte filtros por query string (estado, desde, hasta), los valide con zod y filtre una lista.',
        'Implementa un limitador de peticiones por clave de API en Express con ventana deslizante en memoria.',
        'Escribe una función que reintente una operación asíncrona con backoff exponencial y un máximo de intentos.',
        'Crea un enrutador de Express versionado (/v1 y /v2) donde v2 cambie el formato de respuesta sin romper v1.'
      ],
      eval: [
        'Crea una API con Express para un carrito de compras que calcule subtotal e impuestos y rechace cantidades negativas.',
        'Implementa con node:sqlite un registro de auditoría que guarde quién cambió qué y permita consultar por rango de fechas.',
        'Crea un middleware de autenticación Bearer en Express que distinga 401 (sin token) de 403 (sin permiso).'
      ]
    },
    sql: {
      train: [
        'Diseña el esquema de una barbería con clientes, barberos, servicios y citas, sin citas solapadas por barbero y con índices para la agenda del día.',
        'Escribe consultas de ventas: total por mes, los 5 productos más vendidos y los clientes sin compras en 90 días.',
        'Modela un inventario con movimientos de entrada y salida y una vista de existencias actuales que no permita existencias negativas.',
        'Diseña un esquema de blog con publicaciones, etiquetas (muchos a muchos) y comentarios, y consulta las etiquetas más usadas.',
        'Usa funciones de ventana para calcular el ranking de vendedores por región y la variación respecto al mes anterior.',
        'Crea un esquema de usuarios, roles y permisos con una consulta que diga si un usuario puede realizar una acción.',
        'Escribe una consulta WITH RECURSIVE que recorra un árbol de categorías y devuelva la ruta completa de cada una.',
        'Diseña una tabla de pagos con restricciones CHECK de montos y estados válidos, e índices para buscar por cliente y fecha.'
      ],
      eval: [
        'Diseña el esquema de un gimnasio con membresías, clases y asistencias, y consulta los socios con membresía vencida que siguen asistiendo.',
        'Escribe consultas para una escuela: promedio por materia, alumnos reprobados y el mejor alumno de cada grupo.',
        'Modela reservas de hotel sin solapamientos por habitación y consulta la ocupación por día.'
      ]
    }
  };
  const date = new Intl.DateTimeFormat('es-MX', { dateStyle: 'medium', timeStyle: 'short' });
  const decimal = new Intl.NumberFormat('es-MX', { maximumSignificantDigits: 5 });
  const busy = item => item.status === 'running' || item.status === 'queued';
  const itemPath = item => `/learning/examples/${encodeURIComponent(item.id)}`;
  const badge = item => `<span class="badge ${esc(item.status)}">${esc(status[item.status])}</span>`;
  let state;
  let knowledge;
  let runsHTML;
  let reviewing;
  let limit = 12;
  let saving = false;
  let refreshId = 0;
  let timer;

  function theme(value) {
    document.documentElement.dataset.theme = value;
    $('themeBtn').setAttribute('aria-label', value === 'dark' ? 'Usar tema claro' : 'Usar tema oscuro');
  }

  function toast(message, kind) {
    const item = document.createElement('div');
    item.className = kind;
    item.textContent = message;
    $('_toasts').append(item);
    setTimeout(() => item.remove(), 3400);
  }

  function showLogin() {
    clearTimeout(timer);
    ++refreshId;
    if (state) {
      // Evita reutilizar datos o formularios de otra sesión en esta pestaña.
      $('dashboard').hidden = true;
      location.reload();
      return;
    }
    $('dashboard').hidden = $('logout').hidden = true;
    $('access').hidden = false;
    $('key').focus();
  }

  async function api(path, options = {}) {
    const response = await fetch('/api' + path, {
      method: options.method || 'GET', credentials: 'same-origin', cache: 'no-store',
      headers: options.body ? { 'Content-Type': 'application/json' } : {},
      body: options.body ? JSON.stringify(options.body) : undefined,
      redirect: 'error'
    });
    const data = response.status === 204 ? {} : await response.json();
    if (!response.ok) {
      if (response.status === 401 && path !== '/learning/login') showLogin();
      throw new Error(data.error || 'No se pudo completar la solicitud.');
    }
    return data;
  }

  function showError(el, message) {
    el.hidden = !message;
    el.textContent = message || '';
  }

  async function refresh() {
    if (saving) return;
    clearTimeout(timer);
    const request = ++refreshId;
    $('refresh').disabled = true;
    try {
      const [data, kb] = await Promise.all([api('/learning'), api('/learning/knowledge').catch(() => null)]);
      if (request !== refreshId) return;
      if (kb) {
        knowledge = kb;
        renderKnowledge();
      }
      $('access').hidden = true;
      $('dashboard').hidden = $('logout').hidden = false;
      const previous = state;
      state = data;
      $('workspace').hidden = false;
      $('add').disabled = false;
      showError($('connection'));
      if (JSON.stringify(previous?.examples) !== JSON.stringify(data.examples)) renderGallery();
      renderTraining();
      if ($('review').open) refreshDecision();
    } catch (error) {
      if (request !== refreshId) return;
      if (!state) {
        showLogin();
        showError($('loginError'), error.message);
        return;
      }
      $('connection').classList.add('problem');
      showError($('connection'), error.message);
      $('add').disabled = true;
      $('workspace').hidden = true;
      if (document.querySelector('dialog[open]')) {
        showError($('create').open ? $('createError') : $('reviewError'), error.message);
      }
    } finally {
      if (request === refreshId) {
        $('refresh').disabled = false;
        const working = state?.runs.some(busy) || state?.examples.some(busy) || knowledge?.sources.some(busy);
        timer = setTimeout(refresh, working ? 3500 : 30000);
      }
    }
  }

  async function submit(path, body, message, dialog) {
    if (saving) return;
    saving = true;
    ++refreshId;
    clearTimeout(timer);
    const scope = dialog || $('workspace');
    const controls = [...scope.querySelectorAll('button:enabled, select:enabled, textarea:enabled, input:enabled')];
    controls.forEach(el => { el.disabled = true; });
    scope.setAttribute('aria-busy', 'true');
    try {
      await api('/learning' + path, { method: 'POST', body });
      if (dialog === $('create')) {
        $('filter').value = 'all';
        $('exampleForm').reset();
        limit = 12;
        renderGallery();
      }
      dialog?.close();
      toast(message, 'success');
      return true;
    } catch (error) {
      if (dialog) showError($(dialog.id + 'Error'), error.message);
      else toast(error.message, 'danger');
      return false;
    } finally {
      saving = false;
      controls.forEach(el => { el.disabled = false; });
      scope.removeAttribute('aria-busy');
      await refresh();
    }
  }

  function renderGallery() {
    const filter = $('filter').value;
    const list = state.examples.filter(item => filter === 'all' ||
      (filter === 'processing' ? busy(item) : item.status === filter));
    $('total').textContent = list.length;
    $('empty').hidden = state.examples.length !== 0;
    $('noMatches').hidden = !state.examples.length || !!list.length;
    $('more').hidden = list.length <= limit;
    const focus = document.activeElement.dataset.example;
    $('gallery').innerHTML = list.slice(0, limit).map(item => {
      const code = item.domain && item.domain !== 'html';
      const preview = item.checks
        ? (code
          ? `<span class="code-thumb"><b>${esc(state.domains[item.domain])}</b><span>✓ ${esc(item.checks.passed)} pruebas superadas</span><span class="mono">${esc(item.checks.files.join(' · '))}</span></span>`
          : `<img src="/api${itemPath(item)}/desktop.png" loading="lazy" alt="">`)
        : `<span class="${item.error ? 'problem' : 'hint'}">${esc((item.error || status[item.status]).split('\n')[0])}</span>`;
      const tag = item.checks || item.error ? 'button' : 'article';
      const attrs = tag === 'button' ? `data-example="${esc(item.id)}" aria-haspopup="dialog"` : '';
      return `<${tag} class="card design" ${attrs}>
        <span class="thumb">${preview}</span>
        <span class="details">
          <span class="row">${badge(item)} <span class="hint">${esc(state.domains[item.domain || 'html'])} · ${esc(split[item.split])}</span></span>
          <span class="clamp description">${esc(item.prompt)}</span>
          <span class="hint">${esc(provider[item.provider])} · ${date.format(new Date(item.created))}</span>
          <span class="hint mono">${esc(item.id)}${item.error ? ' · Corregir' : ''}</span>
        </span>
      </${tag}>`;
    }).join('');
    if (focus) $('gallery').querySelector(`[data-example="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
  }

  function renderTraining() {
    $('baseModel').textContent = state.baseModel;
    $('mode').textContent = state.autoTrain ? 'Automático' : 'Manual';
    const incomplete = [];
    for (const [role, minimum] of [['train', state.minTrain], ['eval', state.minEval]]) {
      const count = state.examples.filter(item => item.split === role && item.status === 'approved').length;
      $(role + 'Count').textContent = `${count} / ${minimum}`;
      $(role + 'Progress').max = minimum;
      $(role + 'Progress').value = count;
      if (count < minimum) incomplete.push(`${minimum - count} para ${role === 'train' ? 'entrenar' : 'evaluar'}`);
    }

    const job = state.runs.find(busy);
    $('train').disabled = !!job || incomplete.length > 0;
    $('trainHint').textContent = job ? job.stage || status[job.status]
      : incomplete.length ? `Ejemplos por aprobar · ${incomplete.join(' y ')}.`
      : 'Los ejemplos de evaluación se reservan para medir el resultado.';
    $('active').textContent = state.active || 'Sin adaptador';
    $('rollback').hidden = !state.active;
    $('rollback').disabled = !!job;
    $('rollback').textContent = state.previous ? 'Restaurar versión anterior' : 'Desactivar adaptador';

    const html = state.runs.map(run => {
      const active = run.id === state.active;
      const metrics = run.metrics;
      const scores = metrics && ['base_loss', 'active_loss', 'candidate_loss'].map((key, i) => {
        const name = ['Base', 'Activo al evaluar', 'Candidato'][i];
        return `<div><dt>${name}</dt><dd>${Number.isFinite(metrics[key]) ? decimal.format(metrics[key]) : '—'}</dd></div>`;
      }).join('');
      return `<article class="run">
        <div class="row"><time>${date.format(new Date(run.created))}</time>
          ${active ? '<span class="badge approved">En uso</span>' : badge(run)}</div>
        <p class="mono">${esc(run.id)}</p>
        <p class="hint">${esc(run.trainCount)} para entrenar · ${esc(run.evalCount)} para evaluar</p>
        ${run.error ? `<p class="problem">${esc(run.error)}</p>` : ''}
        ${scores ? `<dl aria-label="Pérdida de evaluación">${scores}</dl>
          <p class="hint">Una pérdida menor indica mayor similitud con el código esperado. La calidad visual requiere revisión.</p>` : ''}
        ${metrics?.checks?.length ? `<ul class="checks">${metrics.checks.map(c => `<li class="${c.passed ? 'ok' : 'problem'}">${c.passed ? '✓' : '✗'} ${esc(state.domains[c.domain])}${c.tests ? ` · ${esc(c.tests)} pruebas` : ''}${c.mode ? ` · ${esc(c.mode)}` : ''}</li>`).join('')}</ul>` : ''}
        ${metrics?.preview ? `<button class="btn btn--ghost" data-compare="${esc(run.id)}">Comparar diseños</button>` : ''}
        ${!active && run.status === 'ready' && run.baseline === state.active
          ? `<button class="btn btn--ghost" data-activate="${esc(run.id)}" ${job ? 'disabled' : ''}>Activar adaptador</button>`
          : ''}
      </article>`;
    }).join('') || '<p class="hint">Aquí aparecerán los resultados de cada entrenamiento.</p>';
    if (runsHTML !== html) {
      $('runs').innerHTML = html;
      runsHTML = html;
    }
  }

  function newExample() {
    const domain = $('domain').value || 'python';
    $('domain').replaceChildren(...Object.entries(state.domains).map(([key, label]) => new Option(label, key)));
    $('domain').value = domain in state.domains ? domain : 'python';
    const options = Object.entries(state.providers).map(([key, model]) => new Option(`${provider[key]} · ${model}`, key));
    const chosen = $('provider').value;
    $('provider').replaceChildren(...options, new Option(provider.manual, 'manual'));
    if (chosen === 'manual' || options.some(opt => opt.value === chosen)) $('provider').value = chosen;
    updateProvider();
    updateSplit();
    showError($('createError'));
    $('create').showModal();
  }

  function updateProvider() {
    const key = $('provider').value;
    $('batchOption').hidden = key === 'manual';
    if (key === 'manual') $('batch').checked = false;
    updateBatch();
    $('manual').hidden = key !== 'manual';
    $('answer').required = key === 'manual';
    $('consent').hidden = key !== 'claude';
    $('pay').required = key === 'claude';
    $('pay').checked = false;
    const domain = $('domain').value;
    const [label, placeholder, hint] = formats[domain];
    $('manualLabel').textContent = label;
    $('answer').placeholder = placeholder;
    $('formatHint').textContent = key === 'manual' ? hint
      : domain === 'html' ? formats.html[2]
      : 'Astra genera el razonamiento, el código y las pruebas, consultando la documentación de Conocimiento. Solo pasa a revisión si las pruebas pasan.';
    $('submitExample').textContent = {
      manual: domain === 'html' ? 'Validar HTML' : 'Ejecutar pruebas', ollama: 'Generar en local', claude: 'Enviar a Claude'
    }[key];
  }

  function lines() {
    return $('prompt').value.split('\n').map(line => line.trim()).filter(Boolean);
  }

  function updateBatch() {
    const batch = $('batch').checked;
    $('batchHint').hidden = !batch;
    $('prompt').maxLength = batch ? 40020 : 2000;
    $('pay').checked = false;
    const count = batch ? lines().length : 1;
    const tasks = briefs[$('domain').value][$('split').value];
    $('ideas').hidden = !batch || !!$('prompt').value;
    $('ideas').textContent = `Cargar ${tasks.length} ideas para ${$('split').value === 'train' ? 'entrenar' : 'evaluar'}`;
    $('cost').textContent = `Autorizo enviar las instrucciones a Claude. Se cobrará ${count === 1 ? 'una llamada' : 'un máximo de ' + count + ' llamadas'} en mi cuenta de Anthropic.`;
  }

  function updateSplit() {
    updateBatch();
    $('splitHint').textContent = $('split').value === 'train'
      ? 'El adaptador aprenderá de este ejemplo cuando lo apruebes.'
      : 'Elige una tarea distinta. Se usará para comparar los modelos sin entrenarlos con ella.';
  }

  function createExample(event) {
    event.preventDefault();
    const body = { provider: $('provider').value, prompt: $('prompt').value.trim(), split: $('split').value, domain: $('domain').value };
    if ($('batch').checked) {
      body.prompts = lines();
      delete body.prompt;
    }
    if (body.provider === 'manual') body.answer = $('answer').value.trim();
    if (body.provider === 'claude') body.confirmCloud = $('pay').checked;
    submit('/examples', body, body.prompts ? 'Lote en cola' : 'Ejemplo en cola', $('create'));
  }

  function openReview(item) {
    if (item.error) {
      newExample();
      $('domain').value = item.domain || 'html';
      $('provider').value = item.provider in state.providers ? item.provider : 'manual';
      $('prompt').value = item.prompt;
      $('split').value = item.split;
      $('batch').checked = false;
      $('answer').value = '';
      updateProvider();
      updateSplit();
      showError($('createError'), item.error);
      if (item.provider === 'manual') {
        api(itemPath(item)).then(data => {
          if ($('create').open && $('prompt').value === item.prompt && !$('answer').value) {
            $('answer').value = data.answer;
          }
        }).catch(error => showError($('createError'), error.message));
      }
      return;
    }
    reviewing = item;
    const code = item.domain && item.domain !== 'html';
    $('brief').textContent = item.prompt;
    if (code) {
      const { passed, files, context } = item.checks;
      $('summary').textContent = [item.model || provider[item.provider], state.domains[item.domain], split[item.split],
        `${passed} pruebas superadas`, files.join(', '),
        context?.length ? `Contexto: ${context.join(', ')}` : 'Sin contexto de Conocimiento'].join(' · ');
    } else {
      const { desktop, mobile, links, images } = item.checks;
      $('summary').textContent = [item.model || provider[item.provider], split[item.split],
        `${desktop.width} × ${desktop.height} px`, `${mobile.width} × ${mobile.height} px`,
        `Enlaces (${links})`, `Imágenes (${images})`].join(' · ');
    }
    const views = code ? [['reasoning', 'Razonamiento'], ['files', 'Código'], ['tests', 'Pruebas']]
      : [['desktop', 'Escritorio'], ['mobile', 'Móvil'], ['code', 'HTML']];
    $('views').innerHTML = views.map(([id, label]) => `<button data-view="${id}">${label}</button>`).join('');
    refreshDecision();
    changeView(views[0][0]);
    $('review').showModal();
    $('review').querySelector('.review-body').scrollTop = 0;
  }

  function refreshDecision() {
    const item = state.examples.find(e => e.id === reviewing.id);
    const locked = state.runs.some(busy);
    $('reject').disabled = locked || !item || item.status === 'rejected';
    $('approve').disabled = locked || !item || item.status === 'approved';
    $('decision').textContent = locked ? 'Revisión en pausa durante el entrenamiento' : status[item?.status];
  }

  async function changeView(view) {
    showError($('reviewError'));
    document.querySelectorAll('[data-view]').forEach(el => {
      el.setAttribute('aria-pressed', String(el.dataset.view === view));
    });
    const text = !['desktop', 'mobile'].includes(view);
    $('source').hidden = !text;
    $('shot').hidden = text;
    document.querySelector('.preview').scrollTop = 0;
    const item = reviewing;
    if (!text) {
      $('shot').alt = view === 'desktop' ? 'Captura de escritorio' : 'Captura de móvil';
      $('shot').src = `/api${itemPath(item)}/${view}.png`;
      return;
    }
    $('source').textContent = 'Cargando…';
    try {
      const data = await api(itemPath(item));
      if (reviewing === item) $('source').textContent = view === 'code' ? data.answer : section(data.answer, view, item);
    } catch (error) {
      if (reviewing === item) $('source').textContent = error.message;
    }
  }

  function section(answer, view, item) {
    const blocks = [...answer.matchAll(/<(razonamiento|archivo|prueba)(?:\s+ruta="([^"]*)")?>\n?([\s\S]*?)\n?<\/\1>/g)];
    if (view === 'reasoning') return blocks.find(b => b[1] === 'razonamiento')?.[3] || '';
    if (view === 'files') return blocks.filter(b => b[1] === 'archivo').map(b => `── ${b[2]} ──\n${b[3]}`).join('\n\n');
    const tests = blocks.filter(b => b[1] === 'prueba').map(b => `── ${b[2]} ──\n${b[3]}`).join('\n\n');
    return `${tests}\n\n── Resultado en el sandbox ──\n${item.checks.output || ''}`;
  }

  function decide(decision) {
    const message = decision === 'approved' ? 'Ejemplo aprobado' : 'Ejemplo rechazado';
    submit(`/examples/${encodeURIComponent(reviewing.id)}/review`, { decision }, message, $('review'));
  }

  function renderKnowledge() {
    $('knowledge').hidden = false;
    $('knowledgeCount').textContent = `${knowledge.sources.length} fuentes · ${knowledge.chunks} fragmentos`;
    if (!$('preset').options.length) {
      $('preset').replaceChildren(...knowledge.presets.map(p => new Option(p.name, p.id)));
      updateSourceForm();
    }
    const html = knowledge.sources.map(source => {
      const where = source.url ? `${source.url}${source.subpath ? ` › ${source.subpath}` : ''}` : '';
      const actions = busy(source) ? '' : `${source.kind !== 'note'
        ? `<button class="btn btn--ghost" data-source="${esc(source.id)}" data-action="refresh">Actualizar</button>` : ''}
        <button class="btn btn--ghost" data-source="${esc(source.id)}" data-action="delete">Quitar</button>`;
      return `<article class="source">
        <div class="row"><b>${esc(source.name)}</b><span class="badge ${esc(source.status)}">${esc(sourceStatus[source.status])}</span></div>
        <p class="hint">${esc(kindLabel[source.kind])} · ${esc(origin[source.origin])} · ${esc(source.chunks)} fragmentos${source.updated ? ` · ${date.format(new Date(source.updated))}` : ''}</p>
        ${where ? `<p class="hint mono">${esc(where)}</p>` : ''}
        ${busy(source) && source.stage ? `<p class="hint">${esc(source.stage)}</p>` : ''}
        ${source.error ? `<p class="problem">${esc(source.error)}</p>` : ''}
        <div class="row actions">${actions}</div>
      </article>`;
    }).join('') || '<p class="hint">Agrega documentación oficial o tus repositorios para que Astra los consulte.</p>';
    if ($('sources').dataset.html !== html) {
      $('sources').innerHTML = html;
      $('sources').dataset.html = html;
    }
  }

  function updateSourceForm() {
    const kind = $('sourceKind').value;
    $('sourceForm').querySelectorAll('[data-kind]').forEach(el => {
      el.hidden = !el.dataset.kind.split(' ').includes(kind);
    });
    $('sourceUrl').placeholder = kind === 'web' ? 'https://docs.ejemplo.com/guia/' : 'https://github.com/usuario/repo.git';
    $('sourceHint').textContent = {
      preset: 'Se descarga solo la carpeta de documentación del repositorio oficial y se indexa en el servidor.',
      git: knowledge?.githubToken ? 'Repositorios públicos o privados de GitHub (hay un token configurado).'
        : 'Repositorios públicos. Para los privados de GitHub, define ASTRA_GITHUB_TOKEN (solo lectura) en /etc/astra-learning.env.',
      web: `Se recorren hasta ${300} páginas del mismo sitio dentro de esa ruta.`,
      note: 'Las notas se indexan al momento y quedan marcadas como tuyas.'
    }[kind];
  }

  function addSource(event) {
    event.preventDefault();
    const kind = $('sourceKind').value;
    const body = { kind };
    if (kind === 'preset') body.preset = $('preset').value;
    if (kind === 'git' || kind === 'web') body.url = $('sourceUrl').value.trim();
    if (kind === 'git') body.subpath = $('sourcePath').value.trim();
    if (kind !== 'preset') body.name = $('sourceName').value.trim();
    if (kind === 'note') body.text = $('noteText').value.trim();
    submit('/knowledge/sources', body, kind === 'note' ? 'Nota guardada' : 'Fuente en cola').then(ok => {
      if (ok) ['sourceUrl', 'sourcePath', 'sourceName', 'noteText'].forEach(id => { $(id).value = ''; });
    });
  }

  async function searchKnowledge(event) {
    event.preventDefault();
    const query = $('searchQuery').value.trim();
    if (!query) return;
    $('searchResults').innerHTML = '<p class="hint">Buscando…</p>';
    try {
      const { results } = await api('/learning/knowledge/search', { method: 'POST', body: { query, k: 5 } });
      $('searchResults').innerHTML = results.map((r, i) => `<details${i === 0 ? ' open' : ''}>
        <summary><b>${esc(r.name)}</b> <span class="hint">${esc(r.title)} · ${esc(origin[r.origin])}</span></summary>
        <pre class="mono">${esc(r.text)}</pre></details>`).join('') || '<p class="hint">Sin resultados.</p>';
    } catch (error) {
      $('searchResults').innerHTML = `<p class="problem">${esc(error.message)}</p>`;
    }
  }

  function init() {
    theme(matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    $('themeBtn').onclick = () => theme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    $('signIn').onsubmit = async event => {
      event.preventDefault();
      if ($('login').disabled) return;
      $('login').disabled = true;
      showError($('loginError'));
      try {
        const request = api('/learning/login', { method: 'POST', body: { key: $('key').value.trim() } });
        $('key').value = '';
        await request;
        await refresh();
      } catch (error) {
        showError($('loginError'), error.message);
        $('key').focus();
      } finally {
        $('login').disabled = false;
      }
    };
    $('logout').onclick = async () => {
      $('logout').disabled = true;
      try {
        await api('/learning/logout', { method: 'POST', body: {} });
        location.reload();
      } catch (error) {
        toast(error.message, 'danger');
        $('logout').disabled = false;
      }
    };
    $('refresh').onclick = refresh;
    $('add').onclick = newExample;
    $('filter').onchange = () => { limit = 12; renderGallery(); };
    $('more').onclick = () => { limit += 12; renderGallery(); };
    $('gallery').onclick = event => {
      const button = event.target.closest('[data-example]');
      if (button) openReview(state.examples.find(item => String(item.id) === button.dataset.example));
    };
    $('provider').onchange = updateProvider;
    $('batch').onchange = updateBatch;
    $('ideas').onclick = () => {
      $('prompt').value = briefs[$('domain').value][$('split').value].join('\n');
      updateBatch();
    };
    $('prompt').oninput = updateBatch;
    $('split').onchange = updateSplit;
    $('exampleForm').onsubmit = createExample;
    document.querySelectorAll('dialog').forEach(dialog => {
      dialog.oncancel = event => { if (saving) event.preventDefault(); };
      dialog.querySelectorAll('[data-close]').forEach(button => { button.onclick = () => dialog.close(); });
    });
    $('views').onclick = event => {
      const button = event.target.closest('[data-view]');
      if (button) changeView(button.dataset.view);
    };
    $('domain').onchange = () => { updateProvider(); updateSplit(); };
    $('sourceKind').onchange = updateSourceForm;
    $('sourceForm').onsubmit = addSource;
    $('searchForm').onsubmit = searchKnowledge;
    $('sources').onclick = event => {
      const button = event.target.closest('[data-source]');
      if (!button) return;
      const source = knowledge.sources.find(item => item.id === button.dataset.source);
      if (button.dataset.action === 'delete' && !confirm(`¿Quitar «${source.name}» del conocimiento?`)) return;
      submit(`/knowledge/sources/${encodeURIComponent(source.id)}/${button.dataset.action}`, {},
        button.dataset.action === 'delete' ? 'Fuente eliminada' : 'Actualización en cola');
    };
    $('shot').onerror = () => showError($('reviewError'), 'No se pudo cargar la captura.');
    $('review').onclose = () => { reviewing = null; $('source').textContent = ''; };
    $('reject').onclick = () => decide('rejected');
    $('approve').onclick = () => decide('approved');
    $('train').onclick = () => submit('/train', {}, 'Entrenamiento en cola');
    $('runs').onclick = event => {
      const runId = event.target.closest('[data-compare]')?.dataset.compare;
      if (runId) {
        const reference = state.runs.find(run => run.id === runId).metrics.preview;
        $('testPrompt').textContent = state.examples.find(item => item.id === reference).prompt;
        $('viewport').onchange = () => {
          for (const [img, key] of [['reference', reference], ['candidate', runId]]) {
            $(img).src = `/api/learning/examples/${encodeURIComponent(key)}/${$('viewport').value}.png`;
          }
        };
        $('viewport').onchange();
        $('comparison').showModal();
        return;
      }
      const id = event.target.closest('[data-activate]')?.dataset.activate;
      if (id && confirm(`¿Activar el adaptador ${id} en el servidor?`)) {
        submit(`/runs/${encodeURIComponent(id)}/promote`, {}, 'Adaptador activado');
      }
    };
    $('rollback').onclick = () => {
      if (confirm(state.previous ? `¿Restaurar el adaptador ${state.previous}?` : '¿Desactivar el adaptador actual?')) {
        submit('/rollback', {}, 'Adaptador actualizado');
      }
    };
    refresh();
  }
  init();
})();
