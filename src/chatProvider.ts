import * as vscode from 'vscode';
import { WebSocketServer, WebSocket } from 'ws';

interface ChatMessage {
  type: 'chat' | 'system';
  from: string;
  text: string;
  time: number;
}

type ClientState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

const SERVER_PORT = 8848;

const PING_INTERVAL = 10_000;         // 客户端心跳 ping 间隔
const PONG_TIMEOUT = 30_000;          // 客户端多久没收到 pong 判定连接已死
const SERVER_SWEEP_INTERVAL = 30_000; // 服务器清理死连接的扫描间隔
const CONNECT_TIMEOUT = 8_000;        // TCP 连接超时
const RECONNECT_BASE_DELAY = 1_000;   // 自动重连基础退避
const RECONNECT_MAX_DELAY = 15_000;   // 自动重连退避上限
const HISTORY_LIMIT = 200;            // webview 重建时回放的历史消息条数上限

export class ChatProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;

  private server?: WebSocketServer;
  private serverRunning = false;
  private serverHeartbeat?: NodeJS.Timeout;

  private client?: WebSocket;
  private clientState: ClientState = 'disconnected';
  private lastTarget?: { ip: string; port: string };
  private everConnected = false;      // 曾经成功连上过（用于区分“首连失败”和“掉线”）
  private reconnectAttempts = 0;
  private reconnectTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private lastPongAt = 0;

  private nickname = '匿名';
  private history: ChatMessage[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly context: vscode.ExtensionContext
  ) {
    this.nickname = this.context.globalState.get<string>('vschat.nickname') ?? '匿名';
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [this.extensionUri] };

    const mediaPath = vscode.Uri.joinPath(this.extensionUri, 'media');
    const scriptUri = view.webview.asWebviewUri(vscode.Uri.joinPath(mediaPath, 'chat.js'));
    const styleUri = view.webview.asWebviewUri(vscode.Uri.joinPath(mediaPath, 'chat.css'));

    view.webview.html = this.getHtml(view, scriptUri, styleUri);

    view.webview.onDidReceiveMessage((msg: any) => {
      switch (msg.type) {
        case 'send':
          this.broadcast({ type: 'chat', from: this.nickname, text: msg.text, time: Date.now() });
          break;
        case 'startServer':
          this.startServer();
          break;
        case 'stopServer':
          this.stopServer();
          break;
        case 'connect':
          if (msg.ip && msg.port) this.openClient(String(msg.ip), String(msg.port));
          break;
        case 'disconnect':
          this.disconnect();
          break;
        case 'stopReconnect':
          this.stopReconnect();
          break;
        case 'setNick':
          if (msg.name) this.applyNickname(String(msg.name).trim());
          break;
        case 'requestState':
          this.postState(true);
          break;
      }
    });

    // 注意：此时 webview 的 JS 可能尚未运行，postMessage 可能丢失；
    // chat.js 加载后会主动发 requestState 兜底。这里只发幂等的状态
    // （按钮文字/输入框值），历史回放只由 requestState 触发，避免重复。
    this.postState(false);
    if (this.history.length === 0) {
      // 直接入历史，由 requestState 回放送达（不会因时序问题显示两次）。
      this.history.push({ type: 'system', from: '系统', text: '就绪。启动服务器或连接他人。', time: Date.now() });
    }
  }

  async setNickname() {
    const name = await vscode.window.showInputBox({ prompt: '输入昵称', value: this.nickname });
    if (name) this.applyNickname(name);
  }

  private applyNickname(name: string) {
    this.nickname = name;
    void this.context.globalState.update('vschat.nickname', name);
    this.appendMessage({ type: 'system', from: '系统', text: `昵称已设为 ${name}`, time: Date.now() });
  }

  // ---------- 服务器 ----------

  startServer() {
    if (this.serverRunning || this.server) {
      vscode.window.showInformationMessage('服务器已启动');
      return;
    }
    const wss = new WebSocketServer({ port: SERVER_PORT });
    const alive = new Set<WebSocket>();

    // 必须监听 'error'（如端口被占用时的 EADDRINUSE），
    // 否则未处理的 error 事件会抛异常，可能导致扩展宿主崩溃。
    wss.on('error', (err: Error) => {
      vscode.window.showErrorMessage(`VSChat 服务器启动失败: ${err.message}`);
      this.cleanupServer();
      this.postServerState();
    });

    // 只有确认 listening 之后才进入“运行中”状态，避免启动失败时 UI 状态错乱。
    wss.on('listening', () => {
      this.server = wss;
      this.serverRunning = true;
      this.postServerState();
      this.appendMessage({ type: 'system', from: '系统', text: `服务器启动于端口 ${SERVER_PORT}`, time: Date.now() });
      vscode.window.showInformationMessage(`VSChat 服务器已启动，端口 ${SERVER_PORT}`);
      this.startServerHeartbeat(wss, alive);
    });

    wss.on('connection', (ws) => {
      alive.add(ws);
      this.appendMessage({ type: 'system', from: '系统', text: '有人连接了', time: Date.now() });
      ws.on('message', (data: any) => {
        try {
          const msg = JSON.parse(data.toString()) as ChatMessage;
          this.appendMessage(msg);
          this.server?.clients.forEach((c) => {
            if (c !== ws && c.readyState === WebSocket.OPEN) c.send(JSON.stringify(msg));
          });
        } catch {}
      });
      ws.on('pong', () => alive.add(ws));
      ws.on('close', () => {
        alive.delete(ws);
        this.appendMessage({ type: 'system', from: '系统', text: '有人断开了', time: Date.now() });
      });
      // 防御：单个连接上的协议错误若无人监听同样会抛异常（close 会随之触发）。
      ws.on('error', () => {});
    });
  }

  stopServer() {
    if (!this.server) {
      vscode.window.showInformationMessage('服务器未启动');
      return;
    }
    this.server.clients.forEach((c) => c.terminate());
    this.cleanupServer();
    this.postServerState();
    this.appendMessage({ type: 'system', from: '系统', text: '服务器已停止', time: Date.now() });
  }

  private startServerHeartbeat(wss: WebSocketServer, alive: Set<WebSocket>) {
    this.serverHeartbeat = setInterval(() => {
      wss.clients.forEach((c) => {
        // 上一轮 ping 后仍未收到 pong 的连接视为已死，立即清理。
        if (!alive.has(c)) {
          c.terminate();
          return;
        }
        alive.delete(c);
        if (c.readyState === WebSocket.OPEN) c.ping();
      });
    }, SERVER_SWEEP_INTERVAL);
    this.serverHeartbeat.unref?.();
  }

  private cleanupServer() {
    if (this.serverHeartbeat) {
      clearInterval(this.serverHeartbeat);
      this.serverHeartbeat = undefined;
    }
    const s = this.server;
    this.server = undefined;
    this.serverRunning = false;
    if (s) {
      s.removeAllListeners();
      try { s.close(); } catch {}
    }
  }

  // ---------- 客户端 ----------

  async connectToServer() {
    const ip = await vscode.window.showInputBox({ prompt: '输入对方 IP', placeHolder: '如 192.168.1.10' });
    if (!ip) return;
    const port = await vscode.window.showInputBox({ prompt: '端口', value: '8848' });
    if (!port) return;
    this.openClient(ip, port);
  }

  private openClient(ip: string, port: string) {
    // 先清理旧连接（含其监听器与定时器），避免连接泄漏和重复消息。
    this.cleanupClient();
    this.lastTarget = { ip, port };
    this.setClientState('connecting');

    const ws = new WebSocket(`ws://${ip}:${port}`);
    this.client = ws;

    // 连接超时：目标主机不存在/不响应时，避免长时间停留在“连接中”。
    const connectTimer = setTimeout(() => {
      if (ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
        this.appendMessage({ type: 'system', from: '系统', text: `连接 ${ip}:${port} 超时`, time: Date.now() });
      }
    }, CONNECT_TIMEOUT);
    connectTimer.unref?.();

    ws.on('open', () => {
      clearTimeout(connectTimer);
      this.everConnected = true;
      this.reconnectAttempts = 0;
      this.setClientState('connected');
      this.appendMessage({ type: 'system', from: '系统', text: `已连接到 ${ip}:${port}`, time: Date.now() });
      this.startHeartbeat(ws);
    });

    ws.on('message', (data: any) => {
      try {
        const msg = JSON.parse(data.toString()) as ChatMessage;
        this.appendMessage(msg);
      } catch {}
    });

    // 客户端心跳：定期 ping，靠 pong 判断连接是否还活着。
    // 拔网线/对端断电这类“静默断线”没有 FIN/RST，只能靠心跳发现。
    ws.on('pong', () => { this.lastPongAt = Date.now(); });

    ws.on('close', () => {
      this.stopHeartbeat();
      // 曾经连接成功过且并非用户主动断开（主动断开时监听器已被移除）
      // → 自动重连；首次连接失败则回到未连接状态。
      if (this.everConnected && this.lastTarget) {
        this.appendMessage({ type: 'system', from: '系统', text: '连接已断开，准备自动重连…', time: Date.now() });
        this.scheduleReconnect();
      } else {
        this.setClientState('disconnected');
      }
    });

    ws.on('error', (err: any) => {
      // 只在首次连接失败时弹窗；自动重连期间的失败只体现在聊天记录里。
      if (this.reconnectAttempts === 0) {
        vscode.window.showErrorMessage(`连接失败: ${err.message}`);
      }
    });
  }

  private startHeartbeat(ws: WebSocket) {
    this.stopHeartbeat();
    this.lastPongAt = Date.now();
    this.heartbeatTimer = setInterval(() => {
      const c = this.client;
      if (!c || c !== ws) {
        this.stopHeartbeat();
        return;
      }
      if (Date.now() - this.lastPongAt > PONG_TIMEOUT) {
        this.appendMessage({ type: 'system', from: '系统', text: '心跳超时，连接可能已丢失', time: Date.now() });
        // 主动终止以立刻触发 close → 走自动重连流程，而不是干等 TCP 超时。
        c.terminate();
        return;
      }
      if (c.readyState === WebSocket.OPEN) c.ping();
    }, PING_INTERVAL);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private scheduleReconnect() {
    if (!this.lastTarget) return;
    const target = this.lastTarget;
    // 指数退避：1s、2s、4s… 封顶 15s，避免网络长时间不可用时刷屏。
    const delay = Math.min(RECONNECT_BASE_DELAY * 2 ** this.reconnectAttempts, RECONNECT_MAX_DELAY);
    this.reconnectAttempts++;
    this.setClientState('reconnecting');
    this.appendMessage({
      type: 'system',
      from: '系统',
      text: `将在 ${Math.round(delay / 1000)} 秒后重连（第 ${this.reconnectAttempts} 次）`,
      time: Date.now(),
    });
    const timer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.openClient(target.ip, target.port);
    }, delay);
    timer.unref?.();
    this.reconnectTimer = timer;
  }

  disconnect() {
    if (this.clientState === 'disconnected') {
      vscode.window.showInformationMessage('当前未连接服务器');
      return;
    }
    this.closeClient('已断开连接');
  }

  stopReconnect() {
    if (this.clientState === 'disconnected') return;
    this.closeClient('已停止自动重连');
  }

  private closeClient(sysText: string) {
    this.cleanupClient();
    this.everConnected = false;
    this.reconnectAttempts = 0;
    this.setClientState('disconnected');
    this.appendMessage({ type: 'system', from: '系统', text: sysText, time: Date.now() });
  }

  private cleanupClient() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.stopHeartbeat();
    const c = this.client;
    this.client = undefined;
    if (c) {
      // 移除全部监听器再终止：
      // 1. 用户主动断开不会再追加“连接已断开”之类的多余系统消息；
      // 2. 旧连接不会再写入任何状态。
      c.removeAllListeners();
      // terminate()（尤其是 CONNECTING 状态下的 abortHandshake）会异步补发 'error'，
      // 零监听器的 'error' 事件会抛异常，必须留一个兜底监听。
      c.on('error', () => {});
      try { c.terminate(); } catch {}
    }
  }

  // ---------- webview 同步 ----------

  private postServerState() {
    this.view?.webview.postMessage({ type: 'serverState', running: this.serverRunning });
  }

  private setClientState(state: ClientState) {
    this.clientState = state;
    this.view?.webview.postMessage({ type: 'clientState', state });
  }

  private postState(withHistory: boolean) {
    this.postServerState();
    this.setClientState(this.clientState);
    this.view?.webview.postMessage({ type: 'nick', name: this.nickname });
    // 回放历史消息：webview 被销毁重建（侧边栏收起再展开）后聊天记录不丢。
    if (withHistory) {
      for (const m of this.history) {
        this.view?.webview.postMessage({ type: 'message', msg: m });
      }
    }
  }

  private broadcast(msg: ChatMessage) {
    const data = JSON.stringify(msg);
    this.appendMessage(msg);
    if (this.server) {
      this.server.clients.forEach((c) => {
        if (c.readyState === WebSocket.OPEN) c.send(data);
      });
    }
    if (this.client && this.client.readyState === WebSocket.OPEN) {
      this.client.send(data);
    }
  }

  private appendMessage(msg: ChatMessage) {
    this.history.push(msg);
    if (this.history.length > HISTORY_LIMIT) this.history.shift();
    this.view?.webview.postMessage({ type: 'message', msg });
  }

  private getHtml(view: vscode.WebviewView, scriptUri: vscode.Uri, styleUri: vscode.Uri): string {
    return `<!DOCTYPE html>
    <html lang="zh">
    <head>
    <meta charset="UTF-8" />
    <link rel="stylesheet" href="${styleUri}">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src ${view.webview.cspSource};">
    </head>
    <body>
    <div id="toolbar">
      <div class="toolbar-row">
        <input id="nick" placeholder="昵称" />
        <button id="btn-nick">设置</button>
      </div>
      <div class="toolbar-row">
        <button id="btn-server">启动服务器</button>
      </div>
      <div class="toolbar-row">
        <input id="ip" placeholder="主机 IP" />
        <input id="port" placeholder="端口" value="8848" />
        <button id="btn-connect">连接</button>
      </div>
    </div>
    <div id="messages"></div>
    <div id="input-area">
        <input id="input" placeholder="输入消息，回车发送" />
    </div>
    <script src="${scriptUri}"></script>
    </body>
    </html>`;
  }
}
