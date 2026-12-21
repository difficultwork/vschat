import * as vscode from 'vscode';
import { ChatProvider } from './chatProvider';

export function activate(context: vscode.ExtensionContext) {
  const provider = new ChatProvider(context.extensionUri, context);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('vschat.sidebar', provider)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('vschat.startServer', () => provider.startServer()),
    vscode.commands.registerCommand('vschat.stopServer', () => provider.stopServer()),
    vscode.commands.registerCommand('vschat.connect', () => provider.connectToServer()),
    vscode.commands.registerCommand('vschat.disconnect', () => provider.disconnect()),
    vscode.commands.registerCommand('vschat.setNickname', () => provider.setNickname()),
    vscode.commands.registerCommand('vschat.sendFile', () => provider.pickAndSendFile())
  );
}

export function deactivate() {}