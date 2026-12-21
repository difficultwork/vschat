import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebSocketServer, WebSocket } from 'ws';

interface ChatMessage {
  type: 'chat' | 'system' | 'file';
  from: string;
  text: string;
  time: number;
  name?: string; // type === 'file' 时的文件名
  size?: number; // type === 'file' 时的大小（字节）
}

// 正在进行的发送（本机是发送方）
interface OutgoingTransfer {
  id: string;           // 16 位 hex，与二进制帧头 8 字节对应
  idBuf: Buffer;        // 二进制帧头用的原始 id
  name: string;
  size: number;
  targets: WebSocket[]; // 建立传输时的目标连接快照
  cancelled: boolean;
  lastReport: number;   // 进度节流时间戳
}

// 正在进行的接收（本机是接收方）
interface IncomingTransfer {
  id: string;
  name: string;
  from: string;
  size: number;
  expectedSha: string;
  src: WebSocket;         // 传输来源连接，其断开时据此中止
  received: number;
  tmpPath: string;
  stream: fs.WriteStream;
  hash: crypto.Hash;
  aborted: boolean;
  lastReport: number;
}

// 远端传来的文件名不可信：去掉路径分隔符与非法字符，防注入/防穿越
function sanitizeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, 120) || 'file';
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

type ClientState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

const SERVER_PORT = 8848;

const PING_INTERVAL = 10_000;         // 客户端心跳 ping 间隔
const PONG_TIMEOUT = 30_000;          // 客户端多久没收到 pong 判定连接已死
const SERVER_SWEEP_INTERVAL = 30_000; // 服务器清理死连接的扫描间隔
const CONNECT_TIMEOUT = 8_000;        // TCP 连接超时
const RECONNECT_BASE_DELAY = 1_000;   // 自动重连基础退避
const RECONNECT_MAX_DELAY = 15_000;   // 自动重连退避上限
const MAX_RECONNECT_ATTEMPTS = 3;     // 自动重连尝试次数上限，超过后放弃
const HISTORY_LIMIT = 200;            // webview 重建时回放的历史消息条数上限
const MAX_FILE_SIZE = 100 * 1024 * 1024; // 单文件大小上限（100 MiB，产品约定）
const FILE_CHUNK_SIZE = 1024 * 1024;     // 文件分块大小（1 MiB）
const FILE_ID_BYTES = 8;                 // 二进制帧头：文件 id 的字节数
const PROGRESS_THROTTLE = 200;           // 进度上报的最小间隔（ms）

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

  // 文件传输：id → 传输状态（本机作为发送方/接收方各一张表）
  private outgoing = new Map<string, OutgoingTransfer>();
  private incoming = new Map<string, IncomingTransfer>();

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
        case 'sendFile':
          void this.pickAndSendFile();
          break;
        case 'cancelTransfer':
          if (msg.id) this.cancelTransfer(String(msg.id));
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
    // 角色互斥：客户端角色活跃（连接中/已连接/重连中）时不允许再启动服务器，
    // 与 webview 中「启动服务器」按钮置灰的规则一致（命令面板同样走这里）。
    if (this.clientState !== 'disconnected') {
      vscode.window.showWarningMessage('客户端连接占用中，请先断开后再启动服务器');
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
      ws.on('message', (data: any, isBinary: boolean) => {
        // 二进制帧 = 文件数据块：本地接收 + 原样转发给其他客户端
        if (isBinary) {
          this.handleBinaryFrame(data as Buffer);
          this.relayBinary(ws, data as Buffer);
          return;
        }
        try {
          const msg = JSON.parse(data.toString());
          if (msg.type === 'chat') {
            this.appendMessage(msg);
            this.relayText(ws, data.toString());
          } else if (msg.type === 'file-start' || msg.type === 'file-cancel') {
            this.handleFileControl(msg, ws);
            this.relayText(ws, data.toString());
          }
        } catch {}
      });
      ws.on('pong', () => alive.add(ws));
      ws.on('close', () => {
        alive.delete(ws);
        this.appendMessage({ type: 'system', from: '系统', text: '有人断开了', time: Date.now() });
        // 来源连接断开：清掉不可能再完成的传输
        this.reapTransfers('连接已断开');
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
    // 客户端连接已终止：清掉不可能再完成的传输
    this.reapTransfers('服务器已停止');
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
    // 角色互斥：服务器运行中不允许再作为客户端连接。自动重连不会走到这里——
    // 重连进行中时 startServer 已被上面的拦截挡住，服务器不可能先行启动。
    if (this.serverRunning) {
      vscode.window.showWarningMessage('服务器正在运行，请先停止服务器再连接他人');
      return;
    }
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

    ws.on('message', (data: any, isBinary: boolean) => {
      // 二进制帧 = 文件数据块（转发由服务器负责，客户端不再转发）
      if (isBinary) {
        this.handleBinaryFrame(data as Buffer);
        return;
      }
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'chat') {
          this.appendMessage(msg);
        } else if (msg.type === 'file-start' || msg.type === 'file-cancel') {
          this.handleFileControl(msg, ws);
        }
      } catch {}
    });

    // 客户端心跳：定期 ping，靠 pong 判断连接是否还活着。
    // 拔网线/对端断电这类“静默断线”没有 FIN/RST，只能靠心跳发现。
    ws.on('pong', () => { this.lastPongAt = Date.now(); });

    ws.on('close', () => {
      this.stopHeartbeat();
      // 传输中的文件随连接一起失败（不做断点续传）
      this.reapTransfers('连接已断开');
      // 曾经连接成功过且并非用户主动断开（主动断开时监听器已被移除）
      // → 自动重连；首次连接失败则回到未连接状态。
      if (this.everConnected && this.lastTarget) {
        if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
          // 已重试 3 次仍未成功：不再无限尝试，回到未连接状态（按钮变回「连接」）。
          this.giveUpReconnect();
        } else {
          this.appendMessage({ type: 'system', from: '系统', text: '连接已断开，准备自动重连…', time: Date.now() });
          this.scheduleReconnect();
        }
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

  // 自动重连达到次数上限：停止重试并回到未连接状态，等用户手动点「连接」。
  private giveUpReconnect() {
    this.everConnected = false;
    this.reconnectAttempts = 0;
    this.setClientState('disconnected');
    this.appendMessage({
      type: 'system',
      from: '系统',
      text: `自动重连 ${MAX_RECONNECT_ATTEMPTS} 次均未成功，已停止。可点击「连接」手动重试。`,
      time: Date.now(),
    });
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
    // 主动断开：传输中的文件一并中止
    this.reapTransfers('已断开连接');
  }

  // ---------- 文件传输（≤100MB，二进制分块） ----------

  async pickAndSendFile() {
    const picks = await vscode.window.showOpenDialog({ openLabel: '选择要发送的文件', canSelectMany: false });
    if (!picks || picks.length === 0) return;
    await this.sendFile(picks[0].fsPath);
  }

  // 当前可用的网络出口：服务器的客户端 + 自身的客户端连接（与聊天广播范围一致）
  private sendTargets(): WebSocket[] {
    const list: WebSocket[] = [];
    if (this.server) {
      this.server.clients.forEach((c) => {
        if (c.readyState === WebSocket.OPEN) list.push(c);
      });
    }
    if (this.client && this.client.readyState === WebSocket.OPEN) list.push(this.client);
    return list;
  }

  private broadcastControl(msg: object) {
    const data = JSON.stringify(msg);
    for (const s of this.sendTargets()) s.send(data);
  }

  private relayText(from: WebSocket, text: string) {
    if (!this.server) return;
    this.server.clients.forEach((c) => {
      if (c !== from && c.readyState === WebSocket.OPEN) c.send(text);
    });
  }

  private relayBinary(from: WebSocket, frame: Buffer) {
    if (!this.server) return;
    this.server.clients.forEach((c) => {
      if (c !== from && c.readyState === WebSocket.OPEN) c.send(frame, { binary: true });
    });
  }

  private async sendFile(filePath: string) {
    const targets = this.sendTargets();
    if (targets.length === 0) {
      vscode.window.showWarningMessage('当前没有已连接的对端，无法发送文件');
      return;
    }
    let size: number;
    try {
      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile()) return;
      size = stat.size;
    } catch (err: any) {
      vscode.window.showErrorMessage(`读取文件失败: ${err.message}`);
      return;
    }
    if (size > MAX_FILE_SIZE) {
      vscode.window.showWarningMessage(`文件超过 ${MAX_FILE_SIZE / 1024 / 1024} MB 上限，无法发送`);
      return;
    }

    const idBuf = crypto.randomBytes(FILE_ID_BYTES);
    const id = idBuf.toString('hex');
    const name = path.basename(filePath);
    const t: OutgoingTransfer = { id, idBuf, name, size, targets, cancelled: false, lastReport: 0 };
    this.outgoing.set(id, t);
    this.appendMessage({ type: 'system', from: '系统', text: `开始发送文件 ${name}（${fmtSize(size)}）`, time: Date.now() });
    this.reportProgress(t, 0, 'send');

    // 先完整读一遍文件算出 SHA-256（接收端用于完整性校验）
    const sha256 = await this.sha256File(filePath);
    if (t.cancelled) return;
    // 通告所有对端准备接收
    this.broadcastControl({ type: 'file-start', id, from: this.nickname, name, size, sha256 });

    const fd = await fs.promises.open(filePath, 'r');
    try {
      let offset = 0;
      while (offset < size && !t.cancelled) {
        const len = Math.min(FILE_CHUNK_SIZE, size - offset);
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await fd.read(buf, 0, len, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
        // in-flight = 1：等这一块写完再读下一块，内存中最多驻留一个分块
        await this.sendFrameTo(t, Buffer.concat([idBuf, buf.subarray(0, bytesRead)]));
        this.reportProgress(t, offset, 'send');
      }
    } catch (err: any) {
      this.abortOutgoing(id, `文件发送失败: ${err.message}`);
      return;
    } finally {
      await fd.close().catch(() => {});
    }

    if (t.cancelled) return; // 消息与清理已由中止路径完成
    this.outgoing.delete(id);
    this.postTransferEnd(id);
    this.appendMessage({ type: 'file', from: this.nickname, name, size, text: '', time: Date.now() });
    this.appendMessage({ type: 'system', from: '系统', text: `文件 ${name} 发送完成`, time: Date.now() });
  }

  // 发送一块二进制帧，等待所有目标写完（in-flight=1 的背压控制）
  private sendFrameTo(t: OutgoingTransfer, frame: Buffer): Promise<void> {
    const sockets = t.targets.filter((s) => s.readyState === WebSocket.OPEN);
    if (sockets.length === 0) return Promise.reject(new Error('连接已断开'));
    return new Promise<void>((resolve, reject) => {
      let pending = sockets.length;
      let failed = false;
      for (const s of sockets) {
        s.send(frame, { binary: true }, (err?: Error) => {
          if (err) failed = true;
          if (--pending === 0) (failed ? reject(new Error('写入连接失败')) : resolve());
        });
      }
    });
  }

  private sha256File(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const rs = fs.createReadStream(filePath);
      rs.on('data', (d) => hash.update(d as Buffer));
      rs.on('error', reject);
      rs.on('end', () => resolve(hash.digest('hex')));
    });
  }

  // 远端发来的文件控制消息（file-start / file-cancel）
  private handleFileControl(msg: any, src: WebSocket) {
    const id = typeof msg.id === 'string' ? msg.id : '';
    if (!id) return;
    if (msg.type === 'file-start') {
      if (this.incoming.has(id)) return;
      const size = Number(msg.size);
      if (!Number.isFinite(size) || size < 0 || size > MAX_FILE_SIZE || typeof msg.sha256 !== 'string') return;
      const name = sanitizeFileName(String(msg.name ?? 'file'));
      const tmpPath = path.join(os.tmpdir(), `vschat-${id}`);
      const stream = fs.createWriteStream(tmpPath);
      const t: IncomingTransfer = {
        id, name, from: String(msg.from ?? '未知'), size,
        expectedSha: msg.sha256, src, received: 0, tmpPath, stream,
        hash: crypto.createHash('sha256'), aborted: false, lastReport: 0,
      };
      stream.on('error', (err: Error) => {
        stream.once('close', () => fs.promises.unlink(t.tmpPath).catch(() => {}));
        if (this.incoming.get(id) !== t) return;
        this.incoming.delete(id);
        t.aborted = true;
        this.postTransferEnd(id);
        this.appendMessage({ type: 'system', from: '系统', text: `接收 ${t.name} 失败: ${err.message}`, time: Date.now() });
      });
      this.incoming.set(id, t);
      this.appendMessage({ type: 'system', from: '系统', text: `${t.from} 发来文件 ${name}（${fmtSize(size)}），正在接收…`, time: Date.now() });
      this.reportProgress(t, 0, 'recv');
      if (size === 0) this.finishIncoming(t);
    } else if (msg.type === 'file-cancel') {
      if (this.outgoing.has(id)) this.abortOutgoing(id, '对方取消了传输');
      else this.abortIncoming(id, '对方取消了传输');
    }
  }

  // 二进制帧：[8B 文件 id][≤1MiB 数据]
  private handleBinaryFrame(data: Buffer) {
    if (data.length <= FILE_ID_BYTES) return;
    const t = this.incoming.get(data.subarray(0, FILE_ID_BYTES).toString('hex'));
    if (!t || t.aborted) return;
    const payload = data.subarray(FILE_ID_BYTES);
    t.received += payload.length;
    if (t.received > t.size) {
      this.abortIncoming(t.id, '接收数据超长');
      return;
    }
    t.hash.update(payload);
    // 直接进写入流队列即可：发送端 in-flight=1，本地积压至多一两块，内存安全
    t.stream.write(payload);
    this.reportProgress(t, t.received, 'recv');
    if (t.received === t.size) this.finishIncoming(t);
  }

  private finishIncoming(t: IncomingTransfer) {
    this.incoming.delete(t.id);
    t.stream.end();
    // 'close' = 数据已刷盘且 fd 已关闭，此时校验/复制/删除临时文件都安全
    t.stream.once('close', () => {
      if (t.aborted) return; // 中止路径已自行清理
      const actual = t.hash.digest('hex');
      this.postTransferEnd(t.id);
      if (actual !== t.expectedSha) {
        this.appendMessage({ type: 'system', from: '系统', text: `文件 ${t.name} 校验失败，已丢弃`, time: Date.now() });
        fs.promises.unlink(t.tmpPath).catch(() => {});
        return;
      }
      void this.saveReceivedFile(t);
    });
  }

  // 收到的文件自动保存到系统「下载」目录（重名自动加序号），随后通知用户
  private async saveReceivedFile(t: IncomingTransfer) {
    try {
      const dest = await this.uniqueDest(this.downloadsDir(), t.name);
      await fs.promises.copyFile(t.tmpPath, dest);
      fs.promises.unlink(t.tmpPath).catch(() => {});
      this.appendMessage({ type: 'file', from: t.from, name: t.name, size: t.size, text: '', time: Date.now() });
      this.appendMessage({ type: 'system', from: '系统', text: `文件 ${t.name} 已保存到 ${dest}`, time: Date.now() });
      const choice = await vscode.window.showInformationMessage(
        `收到文件 ${t.name}（${fmtSize(t.size)}）`,
        '打开所在位置',
        '另存为…'
      );
      if (choice === '打开所在位置') {
        void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(dest));
      } else if (choice === '另存为…') {
        const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(dest) });
        if (target) {
          await fs.promises.copyFile(dest, target.fsPath);
          fs.promises.unlink(dest).catch(() => {});
          this.appendMessage({ type: 'system', from: '系统', text: `文件已另存为 ${target.fsPath}`, time: Date.now() });
        }
      }
    } catch (err: any) {
      this.appendMessage({ type: 'system', from: '系统', text: `保存文件 ${t.name} 失败: ${err.message}`, time: Date.now() });
    }
  }

  private downloadsDir(): string {
    const downloads = path.join(os.homedir(), 'Downloads');
    return fs.existsSync(downloads) ? downloads : os.tmpdir();
  }

  private async uniqueDest(dir: string, name: string): Promise<string> {
    const ext = path.extname(name);
    const base = path.basename(name, ext);
    let dest = path.join(dir, name);
    for (let i = 1; fs.existsSync(dest); i++) {
      dest = path.join(dir, `${base} (${i})${ext}`);
    }
    return dest;
  }

  // 用户点击进度条上的「取消」
  cancelTransfer(id: string) {
    if (!this.outgoing.has(id) && !this.incoming.has(id)) return;
    if (this.outgoing.has(id)) {
      this.broadcastControl({ type: 'file-cancel', id });
      this.abortOutgoing(id, '已取消发送');
    } else {
      this.abortIncoming(id, '已取消接收'); // abortIncoming 内部会广播 file-cancel
    }
  }

  private abortOutgoing(id: string, reason: string) {
    const t = this.outgoing.get(id);
    if (!t) return;
    this.outgoing.delete(id);
    t.cancelled = true;
    this.postTransferEnd(id);
    this.appendMessage({ type: 'system', from: '系统', text: `发送 ${t.name} 中止：${reason}`, time: Date.now() });
  }

  private abortIncoming(id: string, reason: string) {
    const t = this.incoming.get(id);
    if (!t) return;
    this.incoming.delete(id);
    t.aborted = true;
    t.stream.destroy();
    t.stream.once('close', () => fs.promises.unlink(t.tmpPath).catch(() => {}));
    this.postTransferEnd(id);
    this.appendMessage({ type: 'system', from: '系统', text: `接收 ${t.name} 中止：${reason}`, time: Date.now() });
    // 通知发送方与其他接收方一并中止（连接已断开时广播自然为空操作）
    this.broadcastControl({ type: 'file-cancel', id });
  }

  // 连接断开/服务器停止后：清理所有不可能再完成的传输
  private reapTransfers(reason: string) {
    for (const t of [...this.outgoing.values()]) {
      if (t.targets.every((s) => s.readyState !== WebSocket.OPEN)) this.abortOutgoing(t.id, reason);
    }
    for (const t of [...this.incoming.values()]) {
      if (t.src.readyState !== WebSocket.OPEN) this.abortIncoming(t.id, reason);
    }
  }

  private reportProgress(t: OutgoingTransfer | IncomingTransfer, bytes: number, dir: 'send' | 'recv') {
    const done = bytes >= t.size;
    if (!done && Date.now() - t.lastReport < PROGRESS_THROTTLE) return;
    t.lastReport = Date.now();
    const percent = t.size === 0 ? 100 : Math.floor((bytes / t.size) * 100);
    this.view?.webview.postMessage({ type: 'transfer', id: t.id, dir, name: t.name, percent });
  }

  private postTransferEnd(id: string) {
    this.view?.webview.postMessage({ type: 'transferEnd', id });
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
    <div id="transfer" hidden></div>
    <div id="input-area">
        <input id="input" placeholder="输入消息，回车发送" />
        <button id="btn-file" title="发送文件（不超过 100MB）">发送文件</button>
    </div>
    <script src="${scriptUri}"></script>
    </body>
    </html>`;
  }
}
