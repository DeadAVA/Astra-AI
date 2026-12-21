// Extensión "Astra" para Chrome: recibe órdenes de Astra (127.0.0.1:7870) y navega en el grupo "Astra".
const PORT = 7870;
let ws = null;

// ── conexión con Astra ────────────────────────────────────────────

let probing = false;

/** Comprueba sin ruido si Astra está abierto antes de abrir el WebSocket. */
async function astraIsRunning() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/astra`, { cache: 'no-store', signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function connect() {
  if (probing || (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))) return;
  probing = true;
  const running = await astraIsRunning();
  probing = false;
  if (!running) return updateBadge();
  try {
    ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  } catch {
    return;
  }
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'hello', version: chrome.runtime.getManifest().version }));
    updateBadge();
  };
  ws.onclose = () => {
    ws = null;
    updateBadge();
  };
  ws.onerror = () => {};
  ws.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!msg.id) return;
    try {
      const result = await handle(msg.method, msg.params || {});
      ws?.send(JSON.stringify({ id: msg.id, result }));
    } catch (err) {
      ws?.send(JSON.stringify({ id: msg.id, error: String(err?.message ?? err) }));
    }
  };
}

const isConnected = () => ws?.readyState === WebSocket.OPEN;

function updateBadge() {
  chrome.action.setBadgeBackgroundColor({ color: '#c678dd' });
  chrome.action.setBadgeText({ text: isConnected() ? '' : '·' });
  chrome.action.setTitle({ title: isConnected() ? 'Astra: conectado' : 'Astra: esperando a que abras Astra' });
}

// Mantener viva la conexión (Chrome duerme las extensiones inactivas) y reintentar si se corta.
setInterval(() => (isConnected() ? ws.send(JSON.stringify({ type: 'ping' })) : connect()), 20_000);
chrome.alarms.create('astra-reconectar', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message?.type === 'status') reply({ connected: isConnected() });
  if (message?.type === 'reconnect') {
    connect();
    setTimeout(() => reply({ connected: isConnected() }), 800);
    return true;
  }
});
connect();
updateBadge();

// ── pestaña y grupo "Astra" ───────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function state() {
  return (await chrome.storage.session.get(['tabId', 'groupId'])) || {};
}

/** La pestaña de Astra (se crea dentro del grupo morado "Astra" si no existe). */
async function astraTab() {
  const { tabId } = await state();
  if (tabId) {
    try {
      return await chrome.tabs.get(tabId);
    } catch {
      // la cerraron
    }
  }
  const tab = await chrome.tabs.create({ url: 'about:blank', active: true });
  await chrome.storage.session.set({ tabId: tab.id });
  await addToGroup(tab.id);
  return tab;
}

async function addToGroup(tabId) {
  const { groupId } = await state();
  try {
    if (groupId) {
      await chrome.tabs.group({ groupId, tabIds: [tabId] });
      return;
    }
  } catch {
    // el grupo ya no existe
  }
  const newGroup = await chrome.tabs.group({ tabIds: [tabId] });
  await chrome.tabGroups.update(newGroup, { title: 'Astra', color: 'purple' });
  await chrome.storage.session.set({ groupId: newGroup });
}

function waitForLoad(tabId, ms) {
  return new Promise((resolve) => {
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') done(true);
    };
    const timer = setTimeout(() => done(false), ms);
    const done = (value) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(value);
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function run(tabId, func, args = []) {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
    return res?.result;
  } catch (err) {
    throw new Error(`No puedo actuar en esta página (${err.message}). Las páginas internas de Chrome no se pueden controlar.`);
  }
}

// ── órdenes de Astra ──────────────────────────────────────────────

async function handle(method, params) {
  const tab = await astraTab();
  switch (method) {
    case 'open': {
      const loaded = waitForLoad(tab.id, 20_000);
      await chrome.tabs.update(tab.id, { url: params.url, active: true });
      await loaded;
      await sleep(800);
      return run(tab.id, snapshot);
    }
    case 'snapshot':
      return run(tab.id, snapshot);
    case 'element':
      return run(tab.id, elementInfo, [params.id]);
    case 'click': {
      const navigated = waitForLoad(tab.id, 4000);
      const ok = await run(tab.id, clickElement, [params.id]);
      if (!ok) throw new Error(`No existe el elemento [${params.id}]. Usa action=read para ver los números actuales.`);
      await Promise.race([navigated, sleep(1200)]);
      await sleep(500);
      return run(tab.id, snapshot);
    }
    case 'type': {
      const navigated = waitForLoad(tab.id, 6000);
      const ok = await run(tab.id, typeInto, [params.id, String(params.text ?? ''), Boolean(params.submit)]);
      if (!ok) throw new Error(`No existe el elemento [${params.id}]. Usa action=read para ver los números actuales.`);
      if (params.submit) await Promise.race([navigated, sleep(1500)]);
      await sleep(500);
      return run(tab.id, snapshot);
    }
    case 'scroll':
      await run(tab.id, (dir) => window.scrollBy(0, (dir === 'up' ? -1 : 1) * window.innerHeight * 0.8), [params.direction]);
      await sleep(400);
      return run(tab.id, snapshot);
    case 'back': {
      const loaded = waitForLoad(tab.id, 8000);
      await run(tab.id, () => history.back());
      await Promise.race([loaded, sleep(2000)]);
      await sleep(500);
      return run(tab.id, snapshot);
    }
    case 'screenshot': {
      // Solo se puede capturar la pestaña visible: se trae al frente.
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      await sleep(300);
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 60 });
      return dataUrl.split(',')[1];
    }
    default:
      throw new Error(`Orden desconocida: ${method}`);
  }
}

// ── funciones que se ejecutan dentro de la página ─────────────────

function snapshot() {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  };
  document.querySelectorAll('[data-astra]').forEach((e) => e.removeAttribute('data-astra'));
  const selector =
    'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [contenteditable=true]';
  const elements = [];
  let n = 0;
  for (const el of document.querySelectorAll(selector)) {
    if (elements.length >= 150 || !visible(el)) continue;
    n++;
    el.setAttribute('data-astra', String(n));
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role');
    const type = tag === 'input' ? el.type || 'text' : '';
    let kind = role || tag;
    if (tag === 'a') kind = 'enlace';
    else if (tag === 'button' || role === 'button' || type === 'submit' || type === 'button') kind = 'botón';
    else if (type === 'checkbox' || type === 'radio') kind = type;
    else if (tag === 'input') kind = 'campo ' + type;
    else if (tag === 'textarea') kind = 'campo de texto';
    else if (tag === 'select') kind = 'lista';
    const value = type === 'password' ? '' : el.value || '';
    const label = (el.getAttribute('aria-label') || el.innerText || el.placeholder || el.title || el.getAttribute('alt') || value || el.name || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    const href = tag === 'a' ? ' → ' + (el.getAttribute('href') || '').slice(0, 80) : '';
    const filled = tag !== 'a' && value && type !== 'submit' && type !== 'button' ? ' (contiene: "' + value.slice(0, 40) + '")' : '';
    elements.push('[' + n + '] ' + kind + ' "' + label + '"' + href + filled);
  }
  return {
    url: location.href,
    title: document.title,
    text: (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').slice(0, 8000),
    elements,
    scroll: Math.round(window.scrollY),
    height: document.documentElement.scrollHeight,
    viewport: window.innerHeight,
  };
}

function elementInfo(id) {
  const el = document.querySelector('[data-astra="' + id + '"]');
  if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  const tag = el.tagName.toLowerCase();
  const label = (el.getAttribute('aria-label') || el.innerText || el.placeholder || el.title || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, kind: tag, label, isLink: tag === 'a' };
}

function clickElement(id) {
  const el = document.querySelector('[data-astra="' + id + '"]');
  if (!el) return false;
  el.scrollIntoView({ block: 'center', inline: 'center' });
  el.focus?.();
  el.click();
  return true;
}

function typeInto(id, text, submit) {
  const el = document.querySelector('[data-astra="' + id + '"]');
  if (!el) return false;
  el.scrollIntoView({ block: 'center' });
  el.focus();
  if (el.isContentEditable) {
    el.textContent = text;
  } else {
    // El "setter" nativo hace que React y otros frameworks noten el cambio.
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  if (submit) {
    const enter = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    const notCancelled = el.dispatchEvent(new KeyboardEvent('keydown', enter));
    el.dispatchEvent(new KeyboardEvent('keyup', enter));
    if (notCancelled && el.form) {
      if (el.form.requestSubmit) el.form.requestSubmit();
      else el.form.submit();
    }
  }
  return true;
}
