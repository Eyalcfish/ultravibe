import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { BridgeError } from "../types/public-api.js";

export function validateCwd(cwd: string): void {
  if (!isAbsolute(cwd)) {
    throw new BridgeError("cwd_not_absolute", "cwd must be an absolute path", { cwd });
  }
  if (!existsSync(cwd)) {
    throw new BridgeError("cwd_not_found", "cwd does not exist", { cwd });
  }
  if (!statSync(cwd).isDirectory()) {
    throw new BridgeError("cwd_not_directory", "cwd must be a directory", { cwd });
  }
}

export function validateDirectories(directories: string[] | undefined): void {
  for (const directory of directories ?? []) validateCwd(directory);
}

export function validateSearchPath(path: string): void {
  if (!isAbsolute(path)) {
    throw new BridgeError("search_path_not_absolute", "path must be an absolute path", { path });
  }
  if (!existsSync(path)) {
    throw new BridgeError("search_path_not_found", "path does not exist", { path });
  }
  try {
    const stats = statSync(path);
    if (!stats.isFile() && !stats.isDirectory()) {
      throw new BridgeError("search_path_invalid", "path must be a file or directory", { path });
    }
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError("search_path_invalid", "path could not be inspected", { path, error: String(error) });
  }
}
