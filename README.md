# VSChat

局域网聊天 VS Code 扩展——同一局域网内的同事直接从 VS Code 侧边栏互发消息，无需部署任何外部服务：一人点「启动服务器」，其他人连过来就能聊。

## 功能特性

- **无需部署服务**：聊天服务器内置于扩展，任意一位用户在 VS Code 里一键开启，其他人直接连接
- **断线自动重连**：连接意外断开后自动重试（指数退避 1s → 2s → 4s … 封顶 15s），网络恢复后自动续上；按钮显示「停止重连」，可随时手动叫停
- **心跳保活**：客户端每 10s ping 一次，30s 未收到 pong 即判定断线；服务器每 30s 清理一次死连接。拔网线、对端断电这类没有 FIN/RST 的「静默断线」也能在约 30 秒内被发现，而不是干等系统 TCP 超时
- **聊天记录不丢**：侧边栏收起再展开（webview 重建）后，自动回放最近 200 条消息
- **昵称持久化**：昵称保存在 `globalState`，重启 VS Code 仍记得
- **连接状态四态**：连接 / 连接中… / 断开 / 停止重连，按钮与输入框随状态锁定，避免误操作

## 环境要求

- VS Code ≥ 1.80.0
- 处于同一局域网、网络互通的两台或多台机器

## 快速开始

1. **主机方**（任意一位用户）：
   - 点击活动栏的 VSChat 图标，打开侧边栏
   - 点击「**启动服务器**」，服务器将监听所有网卡的 **8848** 端口
   - 把自己的局域网 IP 告诉对方（Windows 用 `ipconfig`，macOS/Linux 用 `ifconfig` / `ip addr` 查看）
   - 首次启动时系统防火墙可能弹出放行提示，请允许
2. **其他用户**：
   - 打开 VSChat 侧边栏，在「主机 IP」输入对方 IP（端口默认 8848）
   - 点击「**连接**」，按钮显示「断开」即连接成功
3. 在顶部输入框填写昵称并点击「设置」，输入消息回车即可发送。主机方可同时服务多个客户端，消息自动广播给所有人。

## 命令

所有功能也可以通过命令面板（`Ctrl+Shift+P` / `Cmd+Shift+P`）使用：

| 命令 | 说明 |
| --- | --- |
| `VSChat: 启动服务器` | 在本机 8848 端口启动聊天服务器 |
| `VSChat: 停止服务器` | 停止服务器并断开所有客户端 |
| `VSChat: 连接服务器` | 通过输入框输入 IP/端口，连接对方 |
| `VSChat: 断开连接` | 主动断开（不会触发自动重连） |
| `VSChat: 设置昵称` | 设置聊天昵称 |

## 工作原理

- 传输层为 WebSocket（[`ws`](https://github.com/websockets/ws) 库），消息为 JSON：`{ type: 'chat' | 'system', from, text, time }`
- 服务器收到客户端消息后原样广播给其他客户端；心跳使用 WebSocket 协议自带的 ping/pong 帧，无额外流量
- 连接为明文 `ws://`，且无身份认证——**只适合可信局域网**，请勿在不受信任的网络中使用

## 开发

```bash
npm install
npm run compile        # 编译到 out/
npm run watch          # 监听式编译
```

按 `F5` 启动扩展开发宿主进行调试。

打包安装：

```bash
npm install -g @vscode/vsce
vsce package                       # 产出 vschat-0.0.1.vsix
code --install-extension vschat-0.0.1.vsix
```

若要发布到扩展市场，需先在 `package.json` 中补充 `publisher` 字段。

## 目录结构

```
├── media/
│   ├── chat.js      # webview 前端：按钮状态机、消息渲染
│   ├── chat.css
│   └── chat.svg     # 活动栏图标
├── src/
│   ├── extension.ts    # 扩展入口：注册视图与命令
│   └── chatProvider.ts # 服务器 / 客户端 / 心跳 / 自动重连 / 状态同步
├── package.json
└── tsconfig.json
```
