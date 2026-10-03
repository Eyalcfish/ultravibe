import { chmod, open, rename, stat, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { BridgeError } from "../types/public-api.js";

export const DEFAULT_MAX_BYTES = 256 * 1024;
export const MAX_MAX_BYTES = 1024 * 1024;

export type TextFileResult = {
  path: string;
  totalBytes: number;
  bytesReturned: number;
  truncated: boolean;
  text: string;
};

export type WriteFileInput = {
  path: string;
  content: string;
  encoding?: "utf8" | "base64";
  overwrite?: boolean;
};

export type WriteFileResult = {
  path: string;
  bytesWritten: number;
  encoding: "utf8" | "base64";
  overwritten: boolean;
};

export async function readTextFile(path: string, maxBytes = DEFAULT_MAX_BYTES): Promise<TextFileResult> {
  assertAbsolutePath(path);
  const info = await fileInfo(path);
  const totalBytes = Number(info.size);
  const bytesToRead = Math.min(totalBytes, maxBytes);
  let bytes: Buffer;
  try {
    const handle = await open(path, "r");
    try {
      bytes = Buffer.alloc(bytesToRead);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      bytes = bytes.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw new BridgeError("file_read_failed", "file could not be read", { path, error: String(error) });
  }
  const decoded = decodeText(bytes, totalBytes > bytes.length, path);
  return { path, totalBytes, bytesReturned: decoded.bytesReturned, truncated: totalBytes > decoded.bytesReturned, text: decoded.text };
}

export async function writeFile(input: WriteFileInput): Promise<WriteFileResult> {
  assertAbsolutePath(input.path);
  const encoding = input.encoding ?? "utf8";
  const overwrite = input.overwrite ?? false;
  const bytes = encoding === "utf8" ? Buffer.from(input.content, "utf8") : decodeBase64(input.content);
  const parent = dirname(input.path);
  await parentDirectory(parent, input.path);
  const overwritten = await targetExists(input.path);
  if (overwritten && !overwrite) throw new BridgeError("file_already_exists", "target file already exists; set overwrite=true to replace it", { path: input.path });
  if (!overwrite) await writeNewFile(input.path, bytes);
  else await replaceFile(input.path, bytes);
  return { path: input.path, bytesWritten: bytes.length, encoding, overwritten };
}

function assertAbsolutePath(path: string): void {
  if (!isAbsolute(path)) throw new BridgeError("file_path_not_absolute", "path must be an absolute path", { path });
}

async function fileInfo(path: string): Promise<Awaited<ReturnType<typeof stat>>> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(path);
  } catch (error) {
    throw new BridgeError("file_path_not_found", "file path does not exist or could not be read", { path, error: String(error) });
  }
  if (!info.isFile()) throw new BridgeError("file_path_invalid", "path must point to a file", { path });
  return info;
}

function decodeText(bytes: Buffer, truncated: boolean, path: string): { text: string; bytesReturned: number } {
  if (bytes.includes(0)) throw new BridgeError("file_not_text", "file appears to be binary; use read_image for image files", { path });
  for (let length = bytes.length; length >= Math.max(0, bytes.length - (truncated ? 3 : 0)); length -= 1) {
    try {
      return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)), bytesReturned: length };
    } catch {
      // A bounded read may cut through one UTF-8 character; retry without its incomplete tail.
    }
  }
  throw new BridgeError("file_not_text", "file is not valid UTF-8 text", { path });
}

function decodeBase64(content: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content)) {
    throw new BridgeError("base64_invalid", "content must be valid standard base64", {});
  }
  const bytes = Buffer.from(content, "base64");
  if (bytes.toString("base64") !== content) throw new BridgeError("base64_invalid", "content must be canonical standard base64", {});
  return bytes;
}

async function parentDirectory(parent: string, path: string): Promise<void> {
  try {
    if (!(await stat(parent)).isDirectory()) throw new BridgeError("file_parent_not_found", "parent path is not a directory", { path, parent });
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError("file_parent_not_found", "parent directory does not exist", { path, parent });
  }
}

async function targetExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new BridgeError("file_path_invalid", "path must point to a file", { path });
    return true;
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    return false;
  }
}

async function writeNewFile(path: string, bytes: Buffer): Promise<void> {
  try {
    const handle = await open(path, "wx");
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new BridgeError("file_already_exists", "target file already exists; set overwrite=true to replace it", { path });
    throw new BridgeError("file_write_failed", "file could not be written", { path, error: String(error) });
  }
}

async function replaceFile(path: string, bytes: Buffer): Promise<void> {
  const temporaryPath = join(dirname(path), `.${randomUUID()}.utility-write`);
  try {
    const originalMode = (await stat(path)).mode & 0o7777;
    const handle = await open(temporaryPath, "wx", originalMode);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temporaryPath, originalMode);
    await rename(temporaryPath, path);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    if (error instanceof BridgeError) throw error;
    throw new BridgeError("file_write_failed", "file could not be written", { path, error: String(error) });
  }
}
