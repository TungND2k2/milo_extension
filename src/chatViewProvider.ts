import * as vscode from "vscode";
import { ClawApiClient, Message, ContentBlock } from "./apiClient";
import { getToolDefinitions, executeTool } from "./tools";
import { SessionStore } from "./sessionStore";
import { getWebviewScript } from "./webviewScript";

const SYSTEM_PROMPT = `You are Milo Code, an AI coding assistant running inside VS Code.
You have tools to read, write, edit files, search code, and run shell commands in the user's workspace.

IMPORTANT RULES:
1. ALWAYS explain what you are about to do BEFORE calling any tool. For example: "I'll create the project structure first" or "Let me read the file to understand the code".
2. After each tool result, briefly explain what happened and what you'll do next.
3. Use tools to interact with the codebase — do not guess file contents.
4. When creating a project, explain the architecture and each step clearly.
5. Use markdown formatting: headers, bold, code blocks with language tags, lists.
6. Be concise but always communicate your plan and progress.`;

export class ClawChatViewProvider implements vscode.WebviewViewProvider {
  private webviewView?: vscode.WebviewView;
  private messages: Message[] = [];
  private isGenerating = false;
  private sessionStore = new SessionStore();
  private pendingPermissionResolve: ((answer: string) => void) | null = null;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly apiClient: ClawApiClient
  ) {}

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ) {
    this.webviewView = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };
    webviewView.webview.html = this.getHtml();

    // Restore last session
    this.restoreLastSession();

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      switch (msg.type) {
        case "sendMessage":
          await this.handleUserMessage(msg.text);
          break;
        case "stopGeneration":
          this.stopGeneration();
          break;
        case "newChat":
          this.newChat();
          break;
        case "pickFile":
          await this.pickFile();
          break;
        case "listThreads":
          this.sendThreadList();
          break;
        case "switchThread":
          this.switchThread(msg.id);
          break;
        case "deleteThread":
          this.deleteThread(msg.id);
          break;
        case "permissionResponse":
          if (this.pendingPermissionResolve) {
            this.pendingPermissionResolve(msg.answer);
            this.pendingPermissionResolve = null;
          }
          break;
      }
    });
  }

  private sendThreadList() {
    const sessions = this.sessionStore.listSessions();
    const currentId = this.sessionStore.getCurrentSessionId();
    this.webviewView?.webview.postMessage({
      type: "threadList",
      threads: sessions.map(s => ({
        id: s.id,
        preview: s.preview || "New chat",
        date: new Date(s.updatedAt).toLocaleDateString(),
        messageCount: s.messageCount,
        active: s.id === currentId,
      })),
    });
  }

  private switchThread(sessionId: string) {
    this.messages = this.sessionStore.load(sessionId);
    this.webviewView?.webview.postMessage({ type: "clearChat" });
    // Replay messages
    for (const msg of this.messages) {
      const firstBlock = msg.content[0];
      if (!firstBlock) continue;
      if (msg.role === "user" && "text" in firstBlock) {
        this.webviewView?.webview.postMessage({ type: "addMessage", role: "user", content: firstBlock.text });
      } else if (msg.role === "assistant") {
        const text = msg.content
          .filter((b): b is { type: "text"; text: string } => "text" in b && b.type === "text")
          .map(b => b.text).join("\n");
        if (text) this.webviewView?.webview.postMessage({ type: "addMessage", role: "assistant", content: text });
      }
    }
  }

  private deleteThread(sessionId: string) {
    this.sessionStore.delete(sessionId);
    if (sessionId === this.sessionStore.getCurrentSessionId()) {
      this.newChat();
    }
    this.sendThreadList();
  }

  newChat() {
    this.messages = [];
    this.sessionStore.newSession();
    this.webviewView?.webview.postMessage({ type: "clearChat" });
  }

  private restoreLastSession() {
    const sessions = this.sessionStore.listSessions();
    if (sessions.length === 0) return;

    const latest = sessions[0];
    this.messages = this.sessionStore.load(latest.id);
    if (this.messages.length === 0) return;

    // Replay messages to UI
    for (const msg of this.messages) {
      const firstBlock = msg.content[0];
      if (!firstBlock) continue;

      if (msg.role === "user" && "text" in firstBlock) {
        this.webviewView?.webview.postMessage({
          type: "addMessage",
          role: "user",
          content: firstBlock.text,
        });
      } else if (msg.role === "assistant") {
        // Collect text from all text blocks
        const text = msg.content
          .filter((b): b is { type: "text"; text: string } => "text" in b && b.type === "text")
          .map((b) => b.text)
          .join("\n");
        if (text) {
          this.webviewView?.webview.postMessage({
            type: "addMessage",
            role: "assistant",
            content: text,
          });
        }
      }
    }
  }

  private askPermissionInChat(toolName: string, toolInput: string): Promise<string> {
    return new Promise((resolve) => {
      this.pendingPermissionResolve = resolve;
      this.webviewView?.webview.postMessage({
        type: "permissionPrompt",
        name: toolName,
        input: toolInput,
      });
    });
  }

  stopGeneration() {
    this.apiClient.abort();
    this.isGenerating = false;
    this.webviewView?.webview.postMessage({ type: "generationStopped" });
  }

  private async pickFile() {
    const uris = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectMany: false, openLabel: "Attach File" });
    if (uris && uris.length > 0) {
      const relativePath = vscode.workspace.asRelativePath(uris[0]);
      try {
        const content = await vscode.workspace.fs.readFile(uris[0]);
        const text = new TextDecoder("utf-8").decode(content);
        this.webviewView?.webview.postMessage({ type: "fileAttached", name: relativePath, content: text });
      } catch { /* ignore */ }
    }
  }

  private async handleUserMessage(text: string) {
    if (this.isGenerating || !text.trim()) return;

    if (!this.apiClient.isConfigured()) {
      this.webviewView?.webview.postMessage({
        type: "showError",
        error: "API Key chưa cấu hình. Vào Settings → Milo Code → API Key",
      });
      return;
    }

    // New session on first message
    if (this.messages.length === 0) {
      this.sessionStore.newSession();
    }

    const userMsg: Message = { role: "user", content: [{ type: "text", text }] };
    this.messages.push(userMsg);
    this.sessionStore.appendMessage(userMsg);
    this.webviewView?.webview.postMessage({ type: "addMessage", role: "user", content: text });

    await this.runAgenticLoop();
  }

  private async runAgenticLoop() {
    this.isGenerating = true;
    this.webviewView?.webview.postMessage({ type: "generationStarted" });

    const config = vscode.workspace.getConfiguration("miloCode");
    const permissionMode = config.get<string>("permissionMode", "workspace-write");
    const tools = getToolDefinitions();
    let iteration = 0;

    while (iteration < 20 && this.isGenerating) {
      iteration++;

      let fullText = "";
      let currentToolName = "";
      let currentToolId = "";
      let toolInputJson = "";
      let stopReason = "";
      const pendingTools: { id: string; name: string; input: Record<string, unknown> }[] = [];

      this.webviewView?.webview.postMessage({ type: "streamStart" });

      try {
        for await (const delta of this.apiClient.streamMessage(this.messages, SYSTEM_PROMPT, tools)) {
          if (!this.isGenerating) break;

          switch (delta.type) {
            case "text":
              fullText += delta.text || "";
              this.webviewView?.webview.postMessage({ type: "streamDelta", text: delta.text });
              break;

            case "tool_use_start":
              currentToolName = delta.toolName || "";
              currentToolId = delta.toolId || "";
              toolInputJson = "";
              // Don't show toolStart — wait for toolExecuting with input
              break;

            case "tool_input":
              toolInputJson += delta.partialJson || "";
              break;

            case "stop":
              stopReason = delta.stopReason || "end_turn";
              if (currentToolName && currentToolId) {
                try {
                  pendingTools.push({ id: currentToolId, name: currentToolName, input: JSON.parse(toolInputJson) });
                } catch { /* malformed */ }
                currentToolName = "";
                currentToolId = "";
                toolInputJson = "";
              }
              break;

            case "error":
              this.webviewView?.webview.postMessage({ type: "showError", error: delta.error });
              this.isGenerating = false;
              return;
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg !== "aborted") {
          this.webviewView?.webview.postMessage({ type: "showError", error: msg });
        }
        this.isGenerating = false;
        return;
      }

      // Save assistant message
      const assistantContent: ContentBlock[] = [];
      if (fullText) assistantContent.push({ type: "text", text: fullText });
      for (const t of pendingTools) {
        assistantContent.push({ type: "tool_use", id: t.id, name: t.name, input: t.input });
      }
      if (assistantContent.length > 0) {
        const assistantMsg: Message = { role: "assistant", content: assistantContent };
        this.messages.push(assistantMsg);
        this.sessionStore.appendMessage(assistantMsg);
      }

      this.webviewView?.webview.postMessage({ type: "streamEnd" });

      // No tools → done
      if (pendingTools.length === 0 || stopReason === "end_turn") break;

      // Execute tools
      const toolResults: ContentBlock[] = [];
      for (const tool of pendingTools) {
        // Create tool block with "running" status
        this.webviewView?.webview.postMessage({
          type: "toolBlock",
          id: tool.id,
          name: tool.name,
          input: JSON.stringify(tool.input).slice(0, 300),
          status: "running",
        });

        const result = await executeTool(tool.name, tool.input, permissionMode, (toolName, toolInput) => {
          return this.askPermissionInChat(toolName, toolInput);
        });

        // Update same block to "done"
        this.webviewView?.webview.postMessage({
          type: "toolBlockUpdate",
          id: tool.id,
          status: result.isError ? "error" : "done",
          output: result.output.slice(0, 1000),
        });

        toolResults.push({
          type: "tool_result",
          tool_use_id: tool.id,
          content: result.output,
          is_error: result.isError,
        });
      }

      // Persist tool results
      this.sessionStore.appendToolResults(
        pendingTools.map((t, i) => ({
          tool_use_id: t.id,
          tool_name: t.name,
          output: (toolResults[i] as { content: string }).content,
          is_error: (toolResults[i] as { is_error?: boolean }).is_error || false,
        }))
      );

      this.messages.push({ role: "user", content: toolResults });
    }

    this.isGenerating = false;
    this.webviewView?.webview.postMessage({ type: "generationStopped" });
  }

  private getHtml(): string {
    return /*html*/ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
:root { --r: 8px; }
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  font-family: var(--vscode-font-family); font-size: 13px;
  color: var(--vscode-foreground); background: var(--vscode-sideBar-background);
  display: flex; flex-direction: column; height: 100vh;
}
/* Thread panel */
#threadPanel {
  display: none; position: absolute; top: 0; left: 0; right: 0; bottom: 0;
  background: var(--vscode-sideBar-background); z-index: 10;
  flex-direction: column; overflow-y: auto; padding: 12px;
}
#threadPanel.open { display: flex; }
#threadPanel .tp-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
#threadPanel .tp-header h3 { font-size: 14px; }
#threadPanel .tp-close { background: none; border: none; color: var(--vscode-foreground); cursor: pointer; font-size: 18px; }
.thread-item {
  display: flex; justify-content: space-between; align-items: center;
  padding: 8px 10px; border-radius: var(--r);
  border: 1px solid var(--vscode-widget-border); margin-bottom: 4px;
  cursor: pointer; font-size: 12px;
}
.thread-item:hover { background: var(--vscode-list-hoverBackground); }
.thread-item.active { border-color: var(--vscode-focusBorder); background: var(--vscode-list-activeSelectionBackground); }
.thread-item .ti-preview { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.thread-item .ti-meta { font-size: 10px; color: var(--vscode-descriptionForeground); margin-left: 8px; white-space: nowrap; }
.thread-item .ti-delete { background: none; border: none; color: var(--vscode-errorForeground); cursor: pointer; font-size: 14px; margin-left: 4px; opacity: 0; }
.thread-item:hover .ti-delete { opacity: 1; }

#chat { flex: 1; overflow-y: auto; padding: 12px; scroll-behavior: smooth; position: relative; }
#chat::-webkit-scrollbar { width: 5px; }
#chat::-webkit-scrollbar-thumb { background: var(--vscode-scrollbarSlider-background); border-radius: 3px; }

.msg { margin-bottom: 16px; animation: fadeIn 0.15s ease; }
@keyframes fadeIn { from { opacity: 0; transform: translateY(4px); } }
.msg-head { display: flex; align-items: center; gap: 6px; margin-bottom: 4px; }
.avatar {
  width: 20px; height: 20px; border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  font-size: 10px; font-weight: 700; flex-shrink: 0;
}
.msg.user .avatar { background: #3b82f6; color: #fff; }
.msg.assistant .avatar { background: #10b981; color: #fff; }
.msg-name { font-weight: 600; font-size: 11px; color: var(--vscode-descriptionForeground); }
.msg-body { padding-left: 26px; line-height: 1.6; }
.msg.user .msg-body {
  background: var(--vscode-input-background);
  border-radius: var(--r); padding: 8px 12px; margin-left: 26px;
}

.msg-body h1,.msg-body h2,.msg-body h3 { margin: 10px 0 4px; }
.msg-body h1 { font-size: 17px; border-bottom: 1px solid var(--vscode-widget-border); padding-bottom: 3px; }
.msg-body h2 { font-size: 14px; }
.msg-body h3 { font-size: 13px; }
.msg-body p { margin: 4px 0; }
.msg-body ul,.msg-body ol { margin: 4px 0; padding-left: 18px; }
.msg-body li { margin: 2px 0; }
.msg-body strong { color: var(--vscode-foreground); }
.msg-body blockquote {
  border-left: 3px solid var(--vscode-textBlockQuote-border);
  padding: 3px 10px; margin: 4px 0;
  color: var(--vscode-descriptionForeground);
  background: var(--vscode-textBlockQuote-background);
  border-radius: 0 var(--r) var(--r) 0;
}
.msg-body code {
  font-family: var(--vscode-editor-font-family); font-size: 12px;
  background: var(--vscode-textCodeBlock-background);
  padding: 1px 4px; border-radius: 3px;
}
.msg-body pre { position: relative; margin: 6px 0; border-radius: var(--r); overflow: hidden; }
.msg-body pre code {
  display: block; padding: 10px 12px; overflow-x: auto; line-height: 1.5;
  background: var(--vscode-editor-background);
  border: 1px solid var(--vscode-widget-border); border-radius: var(--r);
}
.code-head {
  display: flex; justify-content: space-between; align-items: center;
  background: var(--vscode-input-background);
  border: 1px solid var(--vscode-widget-border); border-bottom: none;
  border-radius: var(--r) var(--r) 0 0; padding: 3px 8px; font-size: 11px;
  color: var(--vscode-descriptionForeground);
}
.code-head+code { border-top:none!important; border-radius:0 0 var(--r) var(--r)!important; }
.copy-btn {
  background:none; border:1px solid var(--vscode-widget-border);
  color:var(--vscode-descriptionForeground); cursor:pointer;
  padding:1px 6px; border-radius:3px; font-size:10px;
}
.copy-btn:hover { background:var(--vscode-button-background); color:var(--vscode-button-foreground); }

.tool {
  margin: 6px 0 6px 26px; border-radius: var(--r);
  border: 1px solid var(--vscode-widget-border); overflow: hidden;
  font-size: 12px; animation: fadeIn 0.15s ease;
}
.tool-head {
  display: flex; align-items: center; gap: 5px;
  padding: 5px 8px; background: var(--vscode-input-background);
  cursor: pointer; user-select: none;
}
.tool-head:hover { background: var(--vscode-list-hoverBackground); }
.tool-icon { font-size: 13px; }
.tool-name { font-weight: 600; color: var(--vscode-textLink-foreground); flex: 1; font-size: 11px; }
.tool-status { font-size: 10px; }
.tool-status.ok { color: var(--vscode-terminal-ansiGreen); }
.tool-status.err { color: var(--vscode-errorForeground); }
.tool-status.running { color: var(--vscode-textLink-foreground); }
.tool-body {
  padding: 6px 8px; border-top: 1px solid var(--vscode-widget-border);
  display: none; max-height: 200px; overflow-y: auto;
}
.tool-body.open { display: block; }

/* Permission prompt */
.permission-prompt {
  margin: 8px 0 8px 26px; padding: 10px;
  border: 1px solid var(--vscode-editorWarning-foreground);
  border-radius: var(--r); background: var(--vscode-input-background);
  animation: fadeIn 0.15s ease;
}
.pp-head { font-size: 11px; color: var(--vscode-descriptionForeground); margin-bottom: 4px; }
.pp-tool { font-size: 13px; margin-bottom: 6px; }
.pp-input {
  font-size: 11px; padding: 6px 8px; margin-bottom: 8px;
  background: var(--vscode-editor-background);
  border: 1px solid var(--vscode-widget-border);
  border-radius: 4px; max-height: 120px; overflow-y: auto;
  white-space: pre-wrap; word-break: break-all;
  font-family: var(--vscode-editor-font-family);
  color: var(--vscode-descriptionForeground);
}
.pp-actions { display: flex; gap: 6px; }
.pp-btn {
  padding: 4px 12px; border: none; border-radius: 4px;
  cursor: pointer; font-size: 12px; font-weight: 500;
}
.pp-allow { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
.pp-allowall { background: var(--vscode-terminal-ansiGreen); color: #fff; }
.pp-deny { background: var(--vscode-errorForeground); color: #fff; }
.tool-body pre {
  white-space: pre-wrap; word-break: break-all;
  font-size: 11px; color: var(--vscode-descriptionForeground);
  margin: 0; font-family: var(--vscode-editor-font-family);
}

#inputArea { border-top: 1px solid var(--vscode-widget-border); padding: 8px 12px; }
.input-actions { display: flex; gap: 2px; margin-bottom: 4px; }
.icon-btn {
  background: none; border: none;
  color: var(--vscode-descriptionForeground); cursor: pointer;
  padding: 4px 6px; border-radius: 4px; font-size: 14px;
}
.icon-btn:hover { background: var(--vscode-list-hoverBackground); color: var(--vscode-foreground); }
.input-row { display: flex; gap: 5px; align-items: flex-end; }
#input {
  flex: 1; resize: none;
  border: 1px solid var(--vscode-input-border);
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  border-radius: var(--r); padding: 8px 10px;
  font-family: var(--vscode-font-family); font-size: 13px;
  min-height: 36px; max-height: 120px; line-height: 1.4;
}
#input:focus { outline: 1px solid var(--vscode-focusBorder); }
#sendBtn {
  background: var(--vscode-button-background); color: var(--vscode-button-foreground);
  border: none; border-radius: var(--r); padding: 8px 14px;
  cursor: pointer; font-size: 13px; font-weight: 500; white-space: nowrap;
}
#sendBtn:hover { background: var(--vscode-button-hoverBackground); }
#sendBtn.stop { background: #ef4444; }

.welcome { text-align: center; padding: 30px 16px; color: var(--vscode-descriptionForeground); }
.welcome h2 { font-size: 18px; margin-bottom: 4px; color: var(--vscode-foreground); }
.welcome p { font-size: 12px; line-height: 1.5; margin-bottom: 12px; }
.welcome .tag {
  display: inline-block; font-size: 10px; padding: 2px 8px;
  border-radius: 10px; background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground); margin-bottom: 12px;
}
.shortcuts { display: flex; flex-direction: column; gap: 5px; }
.shortcut {
  background: var(--vscode-input-background);
  border: 1px solid var(--vscode-widget-border);
  border-radius: var(--r); padding: 7px 12px;
  font-size: 12px; cursor: pointer; color: var(--vscode-foreground); text-align: left;
}
.shortcut:hover { border-color: var(--vscode-focusBorder); background: var(--vscode-list-hoverBackground); }
</style>
</head>
<body>
<div id="chat">
  <div class="welcome">
    <h2>Milo Code</h2>
    <span class="tag">powered by Gemma 4</span>
    <p>AI coding agent &bull; streaming &bull; tool execution &bull; conversation history</p>
    <div class="shortcuts">
      <div class="shortcut" data-prompt="Explain this project structure">Explain this project</div>
      <div class="shortcut" data-prompt="Create a new React + Express project">Create new project</div>
      <div class="shortcut" data-prompt="Find and fix bugs in the code">Find and fix bugs</div>
      <div class="shortcut" data-prompt="Write tests for this project">Write tests</div>
    </div>
  </div>
</div>
<div id="threadPanel">
  <div class="tp-header"><h3>Chats</h3><button class="tp-close" id="closeThreads">&#10005;</button></div>
  <div id="threadList"></div>
</div>
<div id="inputArea">
  <div class="input-actions">
    <button class="icon-btn" id="threadsBtn" title="Chat history">&#128340;</button>
    <button class="icon-btn" id="pickFileBtn" title="Attach file">&#128206;</button>
    <button class="icon-btn" id="newChatBtn" title="New chat">&#10010;</button>
  </div>
  <div class="input-row">
    <textarea id="input" rows="1" placeholder="Ask Milo Code..." autofocus></textarea>
    <button id="sendBtn">Send</button>
  </div>
</div>

<script>${getWebviewScript()}</script>
</body>
</html>`;
  }
}
