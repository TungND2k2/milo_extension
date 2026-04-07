# Milo Code

AI coding agent for VS Code — powered by Gemma 4, self-hosted Claude Code alternative.

## Features

- **40+ built-in tools**: read, write, edit files, run commands, search code, and more
- **Agentic loop**: AI automatically uses tools until the task is complete
- **Permission system**: read-only, workspace-write, or full-access
- **Streaming responses** with markdown rendering
- **Self-hosted**: runs on your own GPU, no cloud dependency

## Quick Start

1. Install the extension
2. Open **Settings** → search `Milo Code`
3. Set **API Key** and **Base URL** (provided by your admin)
4. Open Milo Code in the sidebar → start chatting

## How It Works

```
You → Milo Code Extension → Claw Code CLI → Your API → Gemma 4 (GPU)
                                  ↓
                        40+ tools run locally
                        on your machine
```

The extension automatically downloads the Claw Code engine on first use (~13MB).

## Settings

| Setting | Description | Default |
|---|---|---|
| `miloCode.apiKey` | API key for your platform | |
| `miloCode.baseUrl` | API endpoint URL | `https://api.inferx.x-or.cloud` |
| `miloCode.model` | Model name | `gemma4` |
| `miloCode.permissionMode` | Tool permission level | `workspace-write` |
| `miloCode.clawPath` | Custom path to claw binary | auto-download |

## Requirements

- VS Code 1.85+
- API key from your Inferx platform
- Internet connection (for API calls and first-time engine download)

## License

MIT
