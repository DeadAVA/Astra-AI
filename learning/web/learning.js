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
  const provider = { manual: 'HTML propio', ollama: 'Ollama local', claude: 'Claude en la nube' };
  const split = { train: 'Entrenamiento', eval: 'Evaluación' };
  const briefs = {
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
  };
  const date = new Intl.DateTimeFormat('es-MX', { dateStyle: 'medium', timeStyle: 'short' });
  const decimal = new Intl.NumberFormat('es-MX', { maximumSignificantDigits: 5 });
  const busy = item => item.status === 'running' || item.status === 'queued';
  const itemPath = item => `/learning/examples/${encodeURIComponent(item.id)}`;
  const badge = item => `<span class="badge ${esc(item.status)}">${esc(status[item.status])}</span>`;
  let state;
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
      const data = await api('/learning');
      if (request !== refreshId) return;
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
        const working = state?.runs.some(busy) || state?.examples.some(busy);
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
    } catch (error) {
      if (dialog) showError($(dialog.id + 'Error'), error.message);
      else toast(error.message, 'danger');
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
      const preview = item.checks
        ? `<img src="/api${itemPath(item)}/desktop.png" loading="lazy" alt="">`
        : `<span class="${item.error ? 'problem' : 'hint'}">${esc(item.error || status[item.status])}</span>`;
      const tag = item.checks || item.error ? 'button' : 'article';
      const attrs = tag === 'button' ? `data-example="${esc(item.id)}" aria-haspopup="dialog"` : '';
      return `<${tag} class="card design" ${attrs}>
        <span class="thumb">${preview}</span>
        <span class="details">
          <span class="row">${badge(item)} <span class="hint">${esc(split[item.split])}</span></span>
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
    $('submitExample').textContent = {
      manual: 'Validar HTML', ollama: 'Generar en local', claude: 'Enviar a Claude'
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
    const tasks = briefs[$('split').value];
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
    const body = { provider: $('provider').value, prompt: $('prompt').value.trim(), split: $('split').value };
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
    const { desktop, mobile, links, images } = item.checks;
    $('brief').textContent = item.prompt;
    $('summary').textContent = [item.model || provider[item.provider], split[item.split],
      `${desktop.width} × ${desktop.height} px`, `${mobile.width} × ${mobile.height} px`,
      `Enlaces (${links})`, `Imágenes (${images})`].join(' · ');
    refreshDecision();
    changeView('desktop');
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
    $('source').hidden = view !== 'code';
    $('shot').hidden = view === 'code';
    document.querySelector('.preview').scrollTop = 0;
    const item = reviewing;
    if (view !== 'code') {
      $('shot').alt = view === 'desktop' ? 'Captura de escritorio' : 'Captura de móvil';
      $('shot').src = `/api${itemPath(item)}/${view}.png`;
      return;
    }
    $('source').textContent = 'Cargando…';
    try {
      const data = await api(itemPath(item));
      if (reviewing === item) $('source').textContent = data.answer;
    } catch (error) {
      if (reviewing === item) $('source').textContent = error.message;
    }
  }

  function decide(decision) {
    const message = decision === 'approved' ? 'Ejemplo aprobado' : 'Ejemplo rechazado';
    submit(`/examples/${encodeURIComponent(reviewing.id)}/review`, { decision }, message, $('review'));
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
      $('prompt').value = briefs[$('split').value].join('\n');
      updateBatch();
    };
    $('prompt').oninput = updateBatch;
    $('split').onchange = updateSplit;
    $('exampleForm').onsubmit = createExample;
    document.querySelectorAll('dialog').forEach(dialog => {
      dialog.oncancel = event => { if (saving) event.preventDefault(); };
      dialog.querySelectorAll('[data-close]').forEach(button => { button.onclick = () => dialog.close(); });
    });
    document.querySelectorAll('[data-view]').forEach(button => {
      button.onclick = () => changeView(button.dataset.view);
    });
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
