import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as cp from "child_process";
import { ToolDefinition } from "./apiClient";

// ── Tool definitions sent to Gemma ──────────────────────────────────────────

export function getToolDefinitions(): ToolDefinition[] {
  return [
    {
      name: "read_file",
      description: "Read a file from the workspace",
      input_schema: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "Path relative to workspace root" },
        },
        required: ["file_path"],
      },
    },
    {
      name: "write_file",
      description: "Write content to a file in the workspace",
      input_schema: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "Path relative to workspace root" },
          content: { type: "string", description: "File content" },
        },
        required: ["file_path", "content"],
      },
    },
    {
      name: "edit_file",
      description: "Replace a string in a file",
      input_schema: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "Path relative to workspace root" },
          old_string: { type: "string", description: "Text to find" },
          new_string: { type: "string", description: "Text to replace with" },
        },
        required: ["file_path", "old_string", "new_string"],
      },
    },
    {
      name: "glob_search",
      description: "Find files matching a glob pattern",
      input_schema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern like **/*.ts" },
        },
        required: ["pattern"],
      },
    },
    {
      name: "grep_search",
      description: "Search file contents with regex",
      input_schema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regex pattern" },
          path: { type: "string", description: "Directory to search in" },
        },
        required: ["pattern"],
      },
    },
    {
      name: "bash",
      description: "Execute a shell command",
      input_schema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to execute" },
        },
        required: ["command"],
      },
    },
    {
      name: "list_directory",
      description: "List files and directories",
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory path relative to workspace root" },
        },
        required: ["path"],
      },
    },
  ];
}

// ── Tool execution ──────────────────────────────────────────────────────────

// Permission resolver — set by chatViewProvider to handle inline prompts
let pendingPermissionResolve: ((answer: string) => void) | null = null;

export function setPermissionResolver(resolve: (answer: string) => void) {
  pendingPermissionResolve = resolve;
}

export function resolvePermission(answer: string) {
  if (pendingPermissionResolve) {
    pendingPermissionResolve(answer);
    pendingPermissionResolve = null;
  }
}

export async function executeTool(
  name: string,
  input: Record<string, unknown>,
  permissionMode: string,
  askPermission?: (toolName: string, toolInput: string) => Promise<string>
): Promise<{ output: string; isError: boolean }> {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();

  const writeTools = ["write_file", "edit_file"];
  const dangerTools = ["bash"];

  if (permissionMode === "read-only" && (writeTools.includes(name) || dangerTools.includes(name))) {
    return { output: `Permission denied: '${name}' not allowed in read-only mode`, isError: true };
  }
  if (permissionMode === "workspace-write" && dangerTools.includes(name) && askPermission) {
    const answer = await askPermission(name, JSON.stringify(input).slice(0, 500));
    if (answer === "allow_all") {
      await vscode.workspace.getConfiguration("miloCode").update("permissionMode", "danger-full-access", true);
    } else if (answer !== "allow") {
      return { output: `User denied tool '${name}'`, isError: true };
    }
  }

  try {
    switch (name) {
      case "read_file":
        return readFile(workspaceRoot, input.file_path as string);

      case "write_file":
        return writeFile(workspaceRoot, input.file_path as string, input.content as string);

      case "edit_file":
        return editFile(
          workspaceRoot,
          input.file_path as string,
          input.old_string as string,
          input.new_string as string
        );

      case "glob_search":
        return globSearch(input.pattern as string);

      case "grep_search":
        return grepSearch(workspaceRoot, input.pattern as string, input.path as string | undefined);

      case "bash":
        return bashExec(workspaceRoot, input.command as string);

      case "list_directory":
        return listDirectory(workspaceRoot, input.path as string);

      default:
        return { output: `Unknown tool: ${name}`, isError: true };
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { output: `Tool error: ${msg}`, isError: true };
  }
}

// ── Tool implementations ────────────────────────────────────────────────────

function readFile(root: string, filePath: string): { output: string; isError: boolean } {
  const absPath = path.resolve(root, filePath);
  if (!absPath.startsWith(root)) {
    return { output: "Path escapes workspace", isError: true };
  }
  if (!fs.existsSync(absPath)) {
    return { output: `File not found: ${filePath}`, isError: true };
  }
  const content = fs.readFileSync(absPath, "utf-8");
  const lines = content.split("\n").map((line, i) => `${i + 1}\t${line}`).join("\n");
  return { output: lines, isError: false };
}

function writeFile(root: string, filePath: string, content: string): { output: string; isError: boolean } {
  const absPath = path.resolve(root, filePath);
  if (!absPath.startsWith(root)) {
    return { output: "Path escapes workspace", isError: true };
  }
  const dir = path.dirname(absPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(absPath, content, "utf-8");
  return { output: `File written: ${filePath} (${content.length} bytes)`, isError: false };
}

function editFile(
  root: string,
  filePath: string,
  oldString: string,
  newString: string
): { output: string; isError: boolean } {
  const absPath = path.resolve(root, filePath);
  if (!absPath.startsWith(root)) {
    return { output: "Path escapes workspace", isError: true };
  }
  if (!fs.existsSync(absPath)) {
    return { output: `File not found: ${filePath}`, isError: true };
  }
  const content = fs.readFileSync(absPath, "utf-8");
  if (!content.includes(oldString)) {
    return { output: `old_string not found in ${filePath}`, isError: true };
  }
  const newContent = content.replace(oldString, newString);
  fs.writeFileSync(absPath, newContent, "utf-8");
  return { output: `File edited: ${filePath}`, isError: false };
}

async function globSearch(pattern: string): Promise<{ output: string; isError: boolean }> {
  const uris = await vscode.workspace.findFiles(pattern, "**/node_modules/**", 100);
  const files = uris.map((u) => vscode.workspace.asRelativePath(u)).sort();
  return { output: files.join("\n") || "No matches", isError: false };
}

function grepSearch(
  root: string,
  pattern: string,
  searchPath?: string
): { output: string; isError: boolean } {
  const dir = searchPath ? path.resolve(root, searchPath) : root;
  try {
    const result = cp.execSync(
      `grep -rn --include='*' -E ${JSON.stringify(pattern)} ${JSON.stringify(dir)} | head -50`,
      { encoding: "utf-8", timeout: 10000 }
    );
    return { output: result || "No matches", isError: false };
  } catch {
    return { output: "No matches", isError: false };
  }
}

function bashExec(root: string, command: string): { output: string; isError: boolean } {
  try {
    const result = cp.execSync(command, {
      encoding: "utf-8",
      cwd: root,
      timeout: 300000,  // 5 phút — cho npm install, build, etc.
      maxBuffer: 5 * 1024 * 1024,  // 5MB output
    });
    return { output: result, isError: false };
  } catch (err: unknown) {
    const execErr = err as cp.ExecException & { stdout?: string; stderr?: string };
    const output = (execErr.stdout || "") + (execErr.stderr || "") || execErr.message;
    return { output, isError: true };
  }
}

function listDirectory(root: string, dirPath: string): { output: string; isError: boolean } {
  const absPath = path.resolve(root, dirPath);
  if (!absPath.startsWith(root)) {
    return { output: "Path escapes workspace", isError: true };
  }
  if (!fs.existsSync(absPath)) {
    return { output: `Directory not found: ${dirPath}`, isError: true };
  }
  const entries = fs.readdirSync(absPath, { withFileTypes: true });
  const result = entries
    .map((e) => `${e.isDirectory() ? "📁" : "📄"} ${e.name}`)
    .join("\n");
  return { output: result, isError: false };
}
