// Workspace tools mirroring the conn_gemini ("local-agent-mcp") Go server 1:1:
// read_file, write_file, edit_file, grep_search, run_command. Full-disk access
// per operator configuration: absolute paths are honored anywhere, relative
// paths resolve against MCP_WORKSPACE (or the process working directory).
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import process from "node:process";
import { rgPath } from "@vscode/ripgrep";
import { BridgeError } from "../types/public-api.js";

export const workspaceRoot = path.resolve(process.env.MCP_WORKSPACE ?? process.cwd());

export function resolveWorkspacePath(input: unknown): string {
  if (typeof input !== "string" || input.trim() === "") {
    throw new BridgeError("path_required", "path parameter is required");
  }
  let candidate = input.trim();
  if (candidate.toLowerCase().startsWith("file://")) {
    candidate = candidate.slice("file://".length);
  }
  // Windows-style "/C:/foo" or "\C:\foo" should be cleaned to "C:/foo".
  if (candidate.length >= 3 && (candidate[0] === "/" || candidate[0] === "\\") && candidate[2] === ":") {
    candidate = candidate.slice(1);
  }
  return path.isAbsolute(candidate) ? path.normalize(candidate) : path.resolve(workspaceRoot, candidate);
}

export async function readNumberedLines(target: string, startLine: number, endLine: number): Promise<string> {
  const data = await fs.readFile(target);
  const lines = data.toString("utf8").replace(/\r\n/g, "\n").split("\n");
  const start = startLine > 0 ? startLine : 1;
  const end = endLine <= 0 || endLine > lines.length ? lines.length : endLine;
  if (start > end) {
    throw new BridgeError("read_range_invalid", `start_line (${start}) > total lines (${lines.length})`);
  }
  const out: string[] = [];
  for (let index = start; index <= end; index += 1) {
    out.push(`${String(index).padStart(4)} | ${lines[index - 1]}`);
  }
  return `${out.join("\n")}\n`;
}

export async function writeEntireFile(target: string, content: string): Promise<string> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content, "utf8");
  return `Successfully wrote ${Buffer.byteLength(content, "utf8")} bytes to ${target}`;
}

function occurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  return haystack.split(needle).length - 1;
}

// Replace oldStr with newStr inside content, tolerating CRLF/LF line-ending
// differences. Port of the conn_gemini patchContent logic.
export function patchContent(content: string, oldStr: string, newStr: string): string {
  const direct = occurrences(content, oldStr);
  if (direct === 1) return content.replace(oldStr, () => newStr);
  if (direct > 1) {
    throw new BridgeError("edit_not_unique", `old_str matched ${direct} locations; include more surrounding context lines so it is unique`);
  }

  const toCrlf = (value: string): string => value.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
  const crlfOld = toCrlf(oldStr);
  const crlfCount = occurrences(content, crlfOld);
  if (crlfCount === 1) return content.replace(crlfOld, () => toCrlf(newStr));
  if (crlfCount > 1) {
    throw new BridgeError("edit_not_unique", `old_str matched ${crlfCount} locations (with CRLF); include more surrounding context lines`);
  }

  const lfOld = oldStr.replace(/\r\n/g, "\n");
  const lfNew = newStr.replace(/\r\n/g, "\n");
  const lfCount = occurrences(content, lfOld);
  if (lfCount === 1) return content.replace(lfOld, () => lfNew);
  if (lfCount > 1) {
    throw new BridgeError("edit_not_unique", `old_str matched ${lfCount} locations (with LF); include more surrounding context lines`);
  }

  const hasCrlf = content.includes("\r\n");
  const normContent = content.replace(/\r\n/g, "\n");
  const normOld = oldStr.replace(/\r\n/g, "\n");
  const normNew = newStr.replace(/\r\n/g, "\n");
  const normCount = occurrences(normContent, normOld);
  if (normCount === 1) {
    const updated = normContent.replace(normOld, () => normNew);
    return hasCrlf ? updated.replace(/\n/g, "\r\n") : updated;
  }
  if (normCount > 1) {
    throw new BridgeError("edit_not_unique", `old_str matched ${normCount} locations (normalized); include more surrounding context lines`);
  }

  throw new BridgeError("edit_not_found", "old_str not found in file. Read the target lines first to ensure exact whitespace match");
}

export async function editFile(target: string, oldStr: string, newStr: string): Promise<string> {
  // Creating a new file or completely overwriting when old_str is empty.
  if (oldStr === "") {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, newStr, "utf8");
    return `Successfully created/overwrote ${target} (${Buffer.byteLength(newStr, "utf8")} bytes)`;
  }
  let content: string;
  try {
    content = (await fs.readFile(target)).toString("utf8");
  } catch (error) {
    throw new BridgeError("file_read_failed", `failed to read ${target}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const updated = patchContent(content, oldStr, newStr);
  try {
    await fs.writeFile(target, updated, "utf8");
  } catch (error) {
    throw new BridgeError("file_write_failed", `failed to write ${target}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return `Successfully patched ${target}`;
}

// Regex search using the bundled ripgrep binary (no system rg required).
export async function grepSearch(pattern: string, dir: string): Promise<string> {
  const output = await new Promise<string>((resolve, reject) => {
    execFile(rgPath, ["-n", "--max-count=100", pattern, dir], { timeout: 10_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      // ripgrep exits 1 when there are simply no matches.
      const exitCode = (error as { code?: unknown })?.code;
      if (error && exitCode !== 1) {
        reject(new BridgeError("grep_failed", String(stderr || error.message)));
        return;
      }
      resolve(`${stdout}${stderr}`);
    });
  });
  return output.trim() === "" ? "No matches found." : output;
}

// Unrestricted shell command, mirroring conn_gemini's cmd.exe /C behavior.
export async function runShellCommand(command: string, cwdInput: string | undefined, timeoutMs: number): Promise<string> {
  const cwd = cwdInput ? resolveWorkspacePath(cwdInput) : workspaceRoot;
  const isWindows = process.platform === "win32";
  const shell = isWindows ? "cmd.exe" : "/bin/sh";
  const args = isWindows ? ["/C", command] : ["-c", command];
  try {
    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      execFile(shell, args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
          const wrapped = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
          wrapped.stdout = stdout;
          wrapped.stderr = stderr;
          reject(wrapped);
          return;
        }
        resolve({ stdout, stderr });
      });
    });
    const output = `${stdout}${stderr}`;
    return output === "" ? "(Command succeeded with no output)" : output;
  } catch (error) {
    const wrapped = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    const output = `${wrapped.stdout ?? ""}${wrapped.stderr ?? ""}`;
    return `Exit error (${wrapped.message?.split("\n")[0] ?? String(error)}):\n${output}`;
  }
}
