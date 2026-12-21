// Panel de chat de Astra Code (corre dentro del webview de VS Code).
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const log = $('log');
  const input = $('input');
  const sendBtn = $('send');
  const stopBtn = $('stop');
  const status = $('status');
  const titleEl = $('title');
  const historyPanel = $('historyPanel');
  const popup = $('popup');
  const chipsEl = $('chips');
  const modelBtn = $('modelBtn');
  const modeBtn = $('modeBtn');

  let info = null;
  let models = [];
  let efforts = [];
  let permission = { mode: 'normal', modes: [] };
  let skills = [];
  let attachments = [];
  let images = []; // capturas pegadas con Ctrl+V (base64)
  let busy = false;
  let titled = false;
  let current = null; // respuesta del asistente que se está escribiendo
  let reasoning = null; // bloque plegable con el razonamiento
  let tool = null; // herramienta en curso
  let thinkingEl = null;
  let thinkingTimer = null;
  let popupItems = []; // opciones del menú abierto (para navegar con el teclado)
  let popupIndex = 0;

  const EFFORT_TEXT = { bajo: 'Bajo', medio: 'Medio', alto: 'Alto', max: 'Máx' };
  const BUILTIN = [
    { name: 'nueva', description: 'Empezar una conversación nueva (en otra pestaña)', run: () => vscode.postMessage({ type: 'new' }) },
    { name: 'historial', description: 'Ver y retomar conversaciones de este proyecto', run: () => vscode.postMessage({ type: 'history' }) },
    { name: 'deshacer', description: 'Devolver los archivos a como estaban antes del último mensaje', run: () => vscode.postMessage({ type: 'undo' }) },
    { name: 'mcp', description: 'Ver los servidores MCP conectados', run: () => vscode.postMessage({ type: 'mcpStatus' }) },
    { name: 'skills', description: 'Listar las skills disponibles', run: () => vscode.postMessage({ type: 'send', text: '/skills' }) },
    { name: 'modelo', description: 'Cambiar de modelo y esfuerzo', run: () => openModelMenu() },
    { name: 'permisos', description: 'Cambiar el modo de permisos', run: () => openModeMenu() },
    { name: 'clave', description: 'Configurar la clave del servidor', run: () => vscode.postMessage({ type: 'setKey' }) },
  ];

  // ── utilidades ──────────────────────────────────────────────────

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  function nearBottom() {
    return log.scrollHeight - log.scrollTop - log.clientHeight < 120;
  }

  function add(node) {
    const stick = nearBottom();
    log.querySelector('.empty')?.remove();
    log.appendChild(node);
    if (thinkingEl && node !== thinkingEl) log.appendChild(thinkingEl); // el indicador siempre al final
    if (stick) log.scrollTop = log.scrollHeight;
    return node;
  }

  function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  /** Markdown mínimo: bloques de código, `código`, **negritas**, títulos y saltos de línea. */
  function markdown(text) {
    return text
      .split('```')
      .map((part, i) => {
        if (i % 2 === 1) {
          const nl = part.indexOf('\n');
          const code = nl >= 0 ? part.slice(nl + 1) : part;
          return '<pre><code>' + escapeHtml(code.replace(/\n$/, '')) + '</code></pre>';
        }
        return escapeHtml(part)
          .replace(/^#{1,6} (.+)$/gm, '<strong class="h">$1</strong>')
          .replace(/`([^`\n]+)`/g, '<code>$1</code>')
          .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
          .replace(/\n/g, '<br>');
      })
      .join('');
  }

  function setTitle(text) {
    titleEl.textContent = text;
    vscode.postMessage({ type: 'title', title: text });
    saveState();
  }

  /** VS Code guarda este estado: al reiniciar, la pestaña se reabre con su conversación. */
  function saveState() {
    vscode.setState({ conversationId: info ? info.conversationId : null, title: titleEl.textContent });
  }

  function autoGrow() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 240) + 'px';
  }

  // ── bienvenida ("Aprende Astra Code") ───────────────────────────

  const TIPS = [
    ['Pídele que escriba o arregle código', 'Ejecuta las pruebas y arregla lo que falle'],
    ['Selecciona código y pregunta', null, 'Selecciona código en el editor y usa clic derecho → "Preguntar a Astra sobre la selección" (Ctrl+Alt+S), o ＋ → Selección.'],
    ['Dale reglas para recordar', 'Recuerda que en este proyecto uso comillas simples y punto y coma'],
    ['Crea una skill', 'Créame una skill para revisar páginas web: SEO, accesibilidad y textos'],
    ['Revisa una página web', 'Revisa https://www.foreverredwood.com/ y dime qué mejorarías'],
  ];

  function showEmpty() {
    if (log.children.length > 0) return;
    const empty = el('div', 'empty');
    empty.appendChild(el('div', 'logo', '✦ Astra Code'));
    const card = el('div', 'card');
    card.appendChild(el('div', 'card-title', 'Aprende Astra Code'));
    for (const [label, prompt, help] of TIPS) {
      const row = el('div', 'tip');
      row.appendChild(el('span', 'tip-label', label));
      const btn = el('button', 'tip-btn', prompt ? 'Probar' : 'Cómo');
      btn.onclick = () => {
        if (prompt) {
          input.value = prompt;
          autoGrow();
          input.focus();
        } else {
          add(el('div', 'notice', help));
        }
      };
      row.appendChild(btn);
      card.appendChild(row);
    }
    empty.appendChild(card);
    const modeCard = el('div', 'card');
    modeCard.appendChild(el('div', 'card-title', 'Permisos: ' + modeLabel()));
    modeCard.appendChild(el('div', 'card-text', modeDescription() + ' · Cámbialo con el botón de abajo a la derecha.'));
    empty.appendChild(modeCard);
    log.appendChild(empty);
  }

  // ── indicador "pensando…" ───────────────────────────────────────

  function startThinking() {
    stopThinking();
    thinkingEl = el('div', 'thinking');
    const start = Date.now();
    const tick = () => {
      thinkingEl.textContent = '✦ pensando… ' + Math.floor((Date.now() - start) / 1000) + 's';
    };
    tick();
    thinkingTimer = setInterval(tick, 500);
    add(thinkingEl);
  }

  function lastIdea(text) {
    const clean = text.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
    const parts = clean.split(/(?<=[.!?:])\s+/).filter((p) => p.length > 3);
    const idea = parts[parts.length - 1] || clean;
    return idea.length > 110 ? idea.slice(0, 109) + '…' : idea;
  }

  /** Deja el bloque como "✻ Pensó Ns · resumen" (se abre con un clic), como en Claude. */
  function finishReasoning() {
    if (!reasoning) return;
    const text = reasoning.body.textContent;
    const heading = /^\s*\*\*(.+?)\*\*/m.exec(text);
    const clean = text.replace(/\s+/g, ' ').trim();
    let summary = heading ? heading[1].trim() : ((/^(.+?[.!?])(\s|$)/.exec(clean) || [])[1] || clean);
    if (summary.length > 110) summary = summary.slice(0, 109) + '…';
    const seconds = Math.max(1, Math.round((Date.now() - reasoning.start) / 1000));
    reasoning.head.textContent = '✻ Pensó ' + seconds + 's' + (summary ? ' · ' + summary : '');
    reasoning = null;
  }

  function stopThinking() {
    if (thinkingTimer) clearInterval(thinkingTimer);
    thinkingTimer = null;
    thinkingEl?.remove();
    thinkingEl = null;
  }

  // ── estado ──────────────────────────────────────────────────────

  function setBusy(value) {
    busy = value;
    sendBtn.hidden = value;
    stopBtn.hidden = !value;
    if (!value) stopThinking();
  }

  function renderInfo(m) {
    info = m.info;
    efforts = m.efforts || efforts;
    let host = m.server;
    try {
      host = new URL(m.server).host;
    } catch {}
    status.textContent = info.user + ' · ' + host;
    status.title = 'Proyecto: ' + m.root + '\nServidor: ' + m.server + '\nContexto: ' + info.numCtx + ' tokens';
    modelBtn.textContent = info.model + ' · ' + (EFFORT_TEXT[info.effort] || info.effort);
    saveState();
  }

  const modeLabel = () => (permission.modes.find((x) => x.id === permission.mode) || { label: 'Pedir permiso' }).label;
  const modeDescription = () => (permission.modes.find((x) => x.id === permission.mode) || { description: '' }).description;
  const MODE_ICON = { plan: '📋', normal: '🔒', ediciones: '✎', auto: '⚡' };

  function renderPermission() {
    modeBtn.textContent = (MODE_ICON[permission.mode] || '') + ' ' + modeLabel();
    modeBtn.title = modeDescription();
    modeBtn.className = 'tool mode ' + permission.mode;
  }

  // ── menús emergentes (modelo, permisos, adjuntar, comandos) ─────

  function closePopup() {
    popup.hidden = true;
    popup.innerHTML = '';
    popupItems = [];
  }

  function openPopup(title, items, footer) {
    popup.innerHTML = '';
    popup.appendChild(el('div', 'popup-title', title));
    const list = el('div', 'popup-list');
    popupItems = items;
    popupIndex = Math.max(0, items.findIndex((it) => it.selected));
    items.forEach((it, i) => {
      const row = el('div', 'popup-item' + (it.selected ? ' selected' : ''));
      const text = el('div', 'popup-text');
      text.appendChild(el('div', 'popup-label', it.label));
      if (it.description) text.appendChild(el('div', 'popup-desc', it.description));
      row.appendChild(text);
      if (it.selected) row.appendChild(el('span', 'check', '✓'));
      row.onmouseenter = () => highlight(i);
      row.onclick = () => {
        closePopup();
        it.run();
      };
      list.appendChild(row);
    });
    popup.appendChild(list);
    if (footer) popup.appendChild(footer);
    popup.hidden = false;
    highlight(popupIndex);
  }

  function highlight(i) {
    popupIndex = i;
    popup.querySelectorAll('.popup-item').forEach((row, j) => row.classList.toggle('active', j === i));
    popup.querySelectorAll('.popup-item')[i]?.scrollIntoView({ block: 'nearest' });
  }

  function openModelMenu() {
    if (!info) return;
    const items = models.map((m) => ({
      label: m.name + (m.vision ? ' 👁' : ''),
      description: m.tools ? m.description : m.description + ' · no puede usar herramientas',
      selected: m.name === info.model,
      run: () => vscode.postMessage({ type: 'setModel', name: m.name }),
    }));
    // Pie con los puntos de esfuerzo, como en Claude.
    const footer = el('div', 'effort-row');
    footer.appendChild(el('span', 'effort-label', 'Esfuerzo (' + (EFFORT_TEXT[info.effort] || info.effort) + ')'));
    const dots = el('div', 'dots');
    efforts.forEach((level) => {
      const dot = el('button', 'dot' + (level === info.effort ? ' on' : ''));
      dot.title = EFFORT_TEXT[level] || level;
      dot.onclick = (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: 'setEffort', level });
        closePopup();
      };
      dots.appendChild(dot);
    });
    footer.appendChild(dots);
    openPopup('Elige un modelo', items, footer);
  }

  function openModeMenu() {
    openPopup(
      'Permisos',
      permission.modes.map((m) => ({
        label: (MODE_ICON[m.id] || '') + ' ' + m.label,
        description: m.description,
        selected: m.id === permission.mode,
        run: () => vscode.postMessage({ type: 'setPermission', mode: m.id }),
      })),
    );
  }

  function openAttachMenu() {
    openPopup('Adjuntar', [
      { label: 'Selección del editor', description: 'Lo que tienes seleccionado en el archivo abierto', run: () => vscode.postMessage({ type: 'attach', what: 'selection' }) },
      { label: 'Archivo abierto', description: 'El archivo completo que estás editando', run: () => vscode.postMessage({ type: 'attach', what: 'file' }) },
      { label: 'Elegir archivo…', description: 'Buscar cualquier archivo del proyecto', run: () => vscode.postMessage({ type: 'attach', what: 'pick' }) },
    ]);
  }

  /** Menú de "/" filtrado por lo que se va escribiendo. */
  function openSlashMenu(filter) {
    const q = (filter || '').toLowerCase();
    const items = [
      ...BUILTIN.map((c) => ({ label: '/' + c.name, description: c.description, run: () => { input.value = ''; autoGrow(); c.run(); } })),
      ...skills.map((s) => ({
        label: '/' + s.name,
        description: s.description + ' · skill ' + s.scope,
        run: () => {
          input.value = '/' + s.name + ' ';
          autoGrow();
          input.focus();
        },
      })),
    ].filter((it) => it.label.slice(1).startsWith(q));
    if (items.length === 0) return closePopup();
    openPopup('Comandos y skills', items);
  }

  // ── adjuntos ────────────────────────────────────────────────────

  function renderChips() {
    chipsEl.innerHTML = '';
    images.forEach((data, i) => {
      const chip = el('span', 'chip image');
      const img = document.createElement('img');
      img.src = 'data:image/png;base64,' + data;
      chip.appendChild(img);
      const x = el('button', 'chip-x', '×');
      x.title = 'Quitar';
      x.onclick = () => {
        images.splice(i, 1);
        renderChips();
      };
      chip.appendChild(x);
      chipsEl.appendChild(chip);
    });
    attachments.forEach((a, i) => {
      const chip = el('span', 'chip', '📎 ' + a.label);
      const x = el('button', 'chip-x', '×');
      x.title = 'Quitar';
      x.onclick = () => {
        attachments.splice(i, 1);
        renderChips();
      };
      chip.appendChild(x);
      chipsEl.appendChild(chip);
    });
  }

  // ── tarjetas de aprobación ──────────────────────────────────────

  function approvalCard(m) {
    const card = el('div', 'approval');
    card.dataset.id = m.id;
    const titles = {
      edit: (m.isNew ? 'Crear ' : 'Editar ') + m.path,
      command: 'Ejecutar comando',
      browser: 'Navegador',
      mcp: 'Herramienta MCP',
      memory: 'Guardar memoria (' + m.scope + ')',
    };
    card.appendChild(el('div', 'approval-title', titles[m.kind] || m.kind));

    if (m.kind === 'edit') {
      const pre = el('pre', 'diff');
      for (const line of String(m.diff).split('\n')) {
        const cls = /^\s*\d+ - /.test(line) ? 'del' : /^\s*\d+ \+ /.test(line) ? 'add' : 'ctx';
        pre.appendChild(el('div', cls, line.replace(/^ {4}/, '')));
      }
      card.appendChild(pre);
      const open = el('button', 'link', 'Ver en el editor ↗');
      open.onclick = () => vscode.postMessage({ type: 'openDiff', id: m.id });
      card.appendChild(open);
    } else if (m.kind === 'command') {
      card.appendChild(el('pre', 'command', m.command));
    } else if (m.kind === 'mcp') {
      card.appendChild(el('div', 'memory', m.action));
      card.appendChild(el('pre', 'command', m.command));
    } else if (m.kind === 'browser') {
      card.appendChild(el('div', 'memory', m.action));
      card.appendChild(el('div', 'url', m.url));
    } else {
      card.appendChild(el('div', 'memory', '«' + m.content + '»'));
    }

    const actions = el('div', 'actions');
    const yes = el('button', '', 'Aprobar');
    const no = el('button', 'secondary', 'Rechazar');
    const all = el('button', 'secondary', 'Aprobar todas');
    all.title = 'Aprobar este tipo de acción el resto de la sesión';
    actions.append(yes, no, all);
    card.appendChild(actions);

    const answer = (value, feedback) => {
      vscode.postMessage({ type: 'approvalAnswer', id: m.id, answer: value, feedback });
      card.classList.add('done');
      card.querySelectorAll('.actions, textarea, .send-feedback').forEach((n) => n.remove());
      card.appendChild(el('div', 'verdict', value === 'no' ? 'Rechazado' + (feedback ? ': ' + feedback : '') : 'Aprobado'));
    };
    yes.onclick = () => answer('yes');
    all.onclick = () => answer('always');
    no.onclick = () => {
      actions.remove();
      const feedback = el('textarea');
      feedback.placeholder = '¿Qué debería hacer distinto? (opcional, Enter para enviar)';
      const confirm = el('button', 'send-feedback', 'Rechazar');
      card.append(feedback, confirm);
      feedback.focus();
      confirm.onclick = () => answer('no', feedback.value.trim() || undefined);
      feedback.onkeydown = (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          confirm.click();
        }
      };
    };
    add(card);
    yes.focus();
  }

  // ── mensajes desde la extensión ─────────────────────────────────

  window.addEventListener('message', (event) => {
    const m = event.data;
    switch (m.type) {
      case 'info':
        return renderInfo(m);
      case 'models':
        models = m.models;
        return;
      case 'permission':
        permission = { mode: m.mode, modes: m.modes };
        renderPermission();
        if (log.querySelector('.empty')) {
          log.innerHTML = '';
          showEmpty();
        }
        return;
      case 'skillsList':
        skills = m.skills;
        return;
      case 'attached':
        attachments.push(m.attachment);
        renderChips();
        input.focus();
        return;
      case 'busy':
        return setBusy(m.busy);
      case 'waiting':
        current = null;
        reasoning = null;
        return startThinking();
      case 'thinking': {
        if (!reasoning) {
          reasoning = el('details', 'reasoning');
          reasoning.head = reasoning.appendChild(el('summary', '', '✻ pensando…'));
          reasoning.body = reasoning.appendChild(el('pre'));
          reasoning.start = Date.now();
          add(reasoning);
        }
        reasoning.body.textContent += m.text;
        // En vivo: la última idea, para que no se vea solo "pensando…".
        reasoning.head.textContent = '✻ pensando… ' + lastIdea(reasoning.body.textContent);
        return;
      }
      case 'text': {
        stopThinking();
        finishReasoning();
        if (!current) {
          current = add(el('div', 'msg assistant'));
          current.raw = '';
        }
        const stick = nearBottom();
        current.raw += m.text;
        current.innerHTML = markdown(current.raw.replace(/^\s+/, ''));
        if (stick) log.scrollTop = log.scrollHeight;
        return;
      }
      case 'endStream':
        stopThinking();
        finishReasoning();
        current = null;
        return;
      case 'toolStart':
        stopThinking();
        finishReasoning();
        tool = add(el('div', 'tool'));
        tool.appendChild(el('div', 'head', m.label));
        return;
      case 'output': {
        if (!tool) return;
        if (!tool.out) tool.out = tool.appendChild(el('pre', 'out'));
        tool.out.textContent += m.text;
        tool.out.scrollTop = tool.out.scrollHeight;
        return;
      }
      case 'toolEnd':
        (tool ?? add(el('div', 'tool'))).appendChild(el('div', 'result' + (m.isError ? ' error' : ''), '└ ' + m.output));
        tool = null;
        return;
      case 'notice':
        add(el('div', 'notice' + (m.level === 'warn' ? ' warn' : ''), m.text));
        return;
      case 'todos': {
        const box = el('div', 'todos');
        box.appendChild(el('div', 'todos-title', 'Tareas'));
        const mark = { pendiente: '☐', 'en curso': '◐', hecho: '☑' };
        for (const t of m.items) box.appendChild(el('div', 'todo ' + t.status.replace(' ', '-'), (mark[t.status] || '☐') + ' ' + t.text));
        add(box);
        return;
      }
      case 'approval':
        stopThinking();
        return approvalCard(m);
      case 'approvalClosed': {
        const card = log.querySelector('.approval[data-id="' + m.id + '"]');
        if (card && !card.classList.contains('done')) {
          card.classList.add('done');
          card.querySelectorAll('.actions, textarea, .send-feedback').forEach((n) => n.remove());
          card.appendChild(el('div', 'verdict', 'Cancelado'));
        }
        return;
      }
      case 'error': {
        stopThinking();
        const box = add(el('div', 'error', m.message));
        if (m.needsKey) {
          const btn = el('button', 'link', 'Configurar clave');
          btn.onclick = () => vscode.postMessage({ type: 'setKey' });
          box.appendChild(el('br'));
          box.appendChild(btn);
        }
        return;
      }
      case 'cleared':
        log.innerHTML = '';
        current = reasoning = tool = null;
        titled = false;
        titleEl.textContent = 'Nueva conversación';
        stopThinking();
        showEmpty();
        return;
      case 'recent':
        if (m.title) titleEl.textContent = m.title;
        for (const t of m.turns) {
          if (t.role === 'user') add(el('div', 'msg user', t.content));
          else add(el('div', 'msg assistant')).innerHTML = markdown(t.content);
        }
        titled = true;
        return;
      case 'conversations':
        return renderHistory(m.rows);
    }
  });

  function renderHistory(rows) {
    historyPanel.innerHTML = '';
    historyPanel.appendChild(el('div', 'history-title', 'Conversaciones de este proyecto'));
    if (rows.length === 0) historyPanel.appendChild(el('div', 'item', 'Todavía no hay conversaciones.'));
    for (const row of rows) {
      const item = el('div', 'item' + (info && row.id === info.conversationId ? ' current' : ''));
      item.appendChild(el('span', 'title', row.title || '(sin título)'));
      item.appendChild(el('span', 'meta', row.turns + ' msj'));
      item.onclick = () => {
        historyPanel.hidden = true;
        titleEl.textContent = row.title || 'Conversación';
        vscode.postMessage({ type: 'open', id: row.id, title: row.title });
      };
      historyPanel.appendChild(item);
    }
    historyPanel.hidden = false;
  }

  // ── acciones del usuario ────────────────────────────────────────

  function send() {
    const text = input.value.trim();
    if (!text || busy) return;
    closePopup();
    // Comandos propios del panel: /nueva, /historial, /modelo…
    const builtin = BUILTIN.find((c) => text === '/' + c.name);
    if (builtin && builtin.name !== 'skills') {
      input.value = '';
      autoGrow();
      return builtin.run();
    }
    const bubble = add(el('div', 'msg user', text));
    if (attachments.length) bubble.appendChild(el('div', 'attached', attachments.map((a) => '📎 ' + a.label).join('   ')));
    if (!titled) {
      titled = true;
      setTitle(text.replace(/\s+/g, ' ').slice(0, 60));
    }
    if (images.length) bubble.appendChild(el('div', 'attached', '🖼 ' + images.length + (images.length === 1 ? ' imagen' : ' imágenes')));
    vscode.postMessage({ type: 'send', text, attachments, images });
    attachments = [];
    images = [];
    renderChips();
    input.value = '';
    autoGrow();
    log.scrollTop = log.scrollHeight;
  }

  sendBtn.onclick = send;
  stopBtn.onclick = () => vscode.postMessage({ type: 'stop' });
  modelBtn.onclick = (e) => {
    e.stopPropagation();
    popup.hidden ? openModelMenu() : closePopup();
  };
  modeBtn.onclick = (e) => {
    e.stopPropagation();
    popup.hidden ? openModeMenu() : closePopup();
  };
  $('attach').onclick = (e) => {
    e.stopPropagation();
    popup.hidden ? openAttachMenu() : closePopup();
  };
  $('slash').onclick = (e) => {
    e.stopPropagation();
    vscode.postMessage({ type: 'skillsList' });
    input.value = '/';
    input.focus();
    openSlashMenu('');
  };
  document.addEventListener('click', (e) => {
    if (!popup.hidden && !popup.contains(e.target)) closePopup();
  });

  // Ctrl+V con una imagen (por ejemplo, una captura de pantalla) la adjunta para los modelos con visión.
  input.addEventListener('paste', (e) => {
    for (const item of e.clipboardData?.items || []) {
      if (!item.type.startsWith('image/')) continue;
      e.preventDefault();
      const file = item.getAsFile();
      if (!file) continue;
      const reader = new FileReader();
      reader.onload = () => {
        images.push(String(reader.result).split(',')[1]);
        renderChips();
      };
      reader.readAsDataURL(file);
    }
  });

  input.addEventListener('input', () => {
    autoGrow();
    const m = /^\/(\S*)$/.exec(input.value);
    if (m) {
      if (input.value === '/') vscode.postMessage({ type: 'skillsList' });
      openSlashMenu(m[1]);
    } else if (!popup.hidden && popup.querySelector('.popup-title')?.textContent === 'Comandos y skills') {
      closePopup();
    }
  });
  input.addEventListener('keydown', (e) => {
    if (!popup.hidden && popupItems.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        highlight((popupIndex + (e.key === 'ArrowDown' ? 1 : -1) + popupItems.length) % popupItems.length);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && /^\/\S*$/.test(input.value)) {
        e.preventDefault();
        const it = popupItems[popupIndex];
        closePopup();
        it.run();
        return;
      }
      if (e.key === 'Escape') {
        closePopup();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!popup.hidden) closePopup();
      else if (busy) vscode.postMessage({ type: 'stop' });
    }
  });
  $('new').onclick = () => vscode.postMessage({ type: 'new' });
  $('history').onclick = () => {
    if (!historyPanel.hidden) {
      historyPanel.hidden = true;
      return;
    }
    vscode.postMessage({ type: 'history' });
  };

  renderPermission();
  showEmpty();
  input.focus();
  vscode.postMessage({ type: 'ready' });
  vscode.postMessage({ type: 'skillsList' });
})();
