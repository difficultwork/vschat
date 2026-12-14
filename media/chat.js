const vscode = acquireVsCodeApi();
const messagesEl = document.getElementById('messages');
const inputEl = document.getElementById('input');
const ipEl = document.getElementById('ip');
const portEl = document.getElementById('port');

const btnServer = document.getElementById('btn-server');
const btnConnect = document.getElementById('btn-connect');
let serverRunning = false;
// disconnected | connecting | connected | reconnecting
let clientState = 'disconnected';

// 状态未同步前禁用两个状态按钮，避免误操作
btnServer.disabled = true;
btnConnect.disabled = true;

// 主动拉状态
vscode.postMessage({ type: 'requestState' });

function sysMsg(text) {
  const div = document.createElement('div');
  div.className = 'system';
  div.textContent = text;
  messagesEl.appendChild(div);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function renderConnectButton() {
  if (clientState === 'connected') {
    btnConnect.textContent = '断开';
    btnConnect.disabled = false;
  } else if (clientState === 'connecting') {
    btnConnect.textContent = '连接中…';
    btnConnect.disabled = true;
  } else if (clientState === 'reconnecting') {
    btnConnect.textContent = '停止重连';
    btnConnect.disabled = false;
  } else {
    btnConnect.textContent = '连接';
    btnConnect.disabled = false;
  }
  // 非空闲状态下锁定地址输入，避免改了输入框却和实际连接目标不一致
  const lock = clientState !== 'disconnected';
  ipEl.disabled = lock;
  portEl.disabled = lock;
}

document.getElementById('btn-nick').addEventListener('click', () => {
  const name = document.getElementById('nick').value.trim();
  if (name) vscode.postMessage({ type: 'setNick', name });
});

btnServer.addEventListener('click', () => {
  if (btnServer.disabled) return;
  vscode.postMessage({ type: serverRunning ? 'stopServer' : 'startServer' });
});

btnConnect.addEventListener('click', () => {
  if (btnConnect.disabled) return;
  if (clientState === 'connected') {
    vscode.postMessage({ type: 'disconnect' });
  } else if (clientState === 'reconnecting') {
    vscode.postMessage({ type: 'stopReconnect' });
  } else if (clientState === 'disconnected') {
    const ip = ipEl.value.trim();
    const port = portEl.value.trim() || '8848';
    if (!ip) { sysMsg('请填写主机 IP'); return; }
    vscode.postMessage({ type: 'connect', ip, port });
  }
  // connecting：按钮已禁用，无操作
});

inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && inputEl.value.trim()) {
    vscode.postMessage({ type: 'send', text: inputEl.value.trim() });
    inputEl.value = '';
  }
});

window.addEventListener('message', (event) => {
  const { type, msg } = event.data;

  if (type === 'message') {
    const div = document.createElement('div');
    div.className = msg.type === 'system' ? 'system' : 'chat';
    const time = new Date(msg.time).toLocaleTimeString();
    div.textContent = msg.type === 'system'
      ? `[${time}] ${msg.text}`
      : `[${time}] ${msg.from}: ${msg.text}`;
    messagesEl.appendChild(div);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return;
  }

  if (type === 'nick') {
    document.getElementById('nick').value = event.data.name;
    return;
  }

  if (type === 'serverState') {
    serverRunning = event.data.running;
    btnServer.textContent = serverRunning ? '停止服务器' : '启动服务器';
    btnServer.disabled = false;
    return;
  }

  if (type === 'clientState') {
    clientState = event.data.state;
    renderConnectButton();
    return;
  }
});
