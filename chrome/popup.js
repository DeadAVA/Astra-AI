const show = (connected) => {
  document.getElementById('state').className = 'state' + (connected ? ' on' : '');
  document.getElementById('label').textContent = connected ? 'Conectado a Astra' : 'Sin conexión';
  document.getElementById('help').textContent = connected
    ? 'Cuando Astra use el navegador, abrirá pestañas en el grupo morado "Astra" y te pedirá permiso para cada sitio nuevo.'
    : 'Abre Astra (en la terminal o en VS Code) en esta PC. La extensión se conecta sola en unos segundos.';
};

chrome.runtime.sendMessage({ type: 'status' }, (r) => show(Boolean(r?.connected)));
document.getElementById('retry').onclick = () => {
  document.getElementById('label').textContent = 'Conectando…';
  chrome.runtime.sendMessage({ type: 'reconnect' }, (r) => show(Boolean(r?.connected)));
};
