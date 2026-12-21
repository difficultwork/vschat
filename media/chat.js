const vscode = acquireVsCodeApi();
const messagesEl = document.getElementById('messages');
const inputEl = document.getElementById('input');
const ipEl = document.getElementById('ip');
const portEl = document.getElementById('port');

const btnServer = document.getElementById('btn-server');
const btnConnect = document.getElementById('btn-connect');
const btnFile = document.getElementById('btn-file');
const transferEl = document.getElementById('transfer');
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

function fmtSize(n) {
  if (n == null) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

// 文件传输进度行：按传输 id 增删，行内带「取消」按钮
function getTransferRow(id) {
  let row = transferEl.querySelector('.transfer-row[data-id="' + id + '"]');
  if (!row) {
    row = document.createElement('div');
    row.className = 'transfer-row';
    row.dataset.id = id;
    const name = document.createElement('span');
    name.className = 't-name';
    const prog = document.createElement('progress');
    prog.max = 100;
    prog.value = 0;
    const cancel = document.createElement('button');
    cancel.className = 'transfer-cancel';
    cancel.textContent = '取消';
    cancel.addEventListener('click', () => {
      vscode.postMessage({ type: 'cancelTransfer', id });
    });
    row.appendChild(name);
    row.appendChild(prog);
    row.appendChild(cancel);
    transferEl.appendChild(row);
    transferEl.hidden = false;
  }
  return row;
}

function removeTransferRow(id) {
  const row = transferEl.querySelector('.transfer-row[data-id="' + id + '"]');
  if (row) row.remove();
  if (!transferEl.querySelector('.transfer-row')) transferEl.hidden = true;
}

// 按钮状态统一渲染：两个按钮的可用性互相依赖（服务器/客户端角色互斥）
function renderButtons() {
  // 服务器按钮：运行中始终可点击（需要能随时停止）；
  // 未运行且客户端角色活跃（连接中/已连接/重连中）时置灰
  btnServer.textContent = serverRunning ? '停止服务器' : '启动服务器';
  btnServer.disabled = !serverRunning && clientState !== 'disconnected';

  if (clientState === 'connected') {
    btnConnect.textContent = '断开';
  } else if (clientState === 'connecting') {
    btnConnect.textContent = '连接中…';
  } else if (clientState === 'reconnecting') {
    btnConnect.textContent = '停止重连';
  } else {
    btnConnect.textContent = '连接';
  }
  // 连接按钮：连接过程中（原有行为）与服务器运行中（角色互斥）置灰
  btnConnect.disabled = clientState === 'connecting' || serverRunning;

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

btnFile.addEventListener('click', () => {
  vscode.postMessage({ type: 'sendFile' });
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
    const time = new Date(msg.time).toLocaleTimeString();
    let text;
    if (msg.type === 'system') {
      div.className = 'system';
      text = `[${time}] ${msg.text}`;
    } else if (msg.type === 'file') {
      div.className = 'file';
      text = `[${time}] ${msg.from} 发送了文件：${msg.name}（${fmtSize(msg.size)}）`;
    } else {
      div.className = 'chat';
      text = `[${time}] ${msg.from}: ${msg.text}`;
    }
    div.textContent = text;
    messagesEl.appendChild(div);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return;
  }

  if (type === 'transfer') {
    const row = getTransferRow(event.data.id);
    row.querySelector('.t-name').textContent =
      (event.data.dir === 'send' ? '发送：' : '接收：') + event.data.name;
    row.querySelector('progress').value = event.data.percent;
    return;
  }

  if (type === 'transferEnd') {
    removeTransferRow(event.data.id);
    return;
  }

  if (type === 'nick') {
    document.getElementById('nick').value = event.data.name;
    return;
  }

  if (type === 'serverState') {
    serverRunning = event.data.running;
    renderButtons();
    return;
  }

  if (type === 'clientState') {
    clientState = event.data.state;
    renderButtons();
    return;
  }
});
