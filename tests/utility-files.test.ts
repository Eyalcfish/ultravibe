import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createUtilityServer } from "../src/utility/server.js";
import { temporaryDirectory } from "./temp.js";

async function utilityClient(): Promise<Client> {
  const server = createUtilityServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "utility-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

function text(result: unknown): string {
  return ((result as any).content.find((item: any) => item.type === "text") as { text: string }).text;
}

describe("utility read_file", () => {
  it("reads UTF-8, Unicode, and empty text with metadata", async () => {
    const directory = temporaryDirectory("utility-read-");
    const cases = [["ascii.txt", "plain text"], ["unicode.txt", "שלום 🌊"], ["empty.txt", ""]] as const;
    const client = await utilityClient();

    for (const [name, content] of cases) {
      const path = join(directory, name);
      writeFileSync(path, content, "utf8");
      const result = await client.callTool({ name: "read_file", arguments: { path } });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ path, totalBytes: Buffer.byteLength(content), bytesReturned: Buffer.byteLength(content), truncated: false });
      expect(text(result)).toContain(content);
    }
    await client.close();
  });

  it("truncates by bytes without splitting a Unicode character", async () => {
    const path = join(temporaryDirectory("utility-read-"), "unicode.txt");
    writeFileSync(path, "a🌊b", "utf8");
    const client = await utilityClient();

    const result = await client.callTool({ name: "read_file", arguments: { path, maxBytes: 4 } });

    expect(result.structuredContent).toMatchObject({ totalBytes: 6, bytesReturned: 1, truncated: true });
    expect(text(result)).toContain("a");
    expect(text(result)).not.toContain("🌊");
    await client.close();
  });

  it("rejects missing, relative, directory, and binary files", async () => {
    const directory = temporaryDirectory("utility-read-");
    const binary = join(directory, "binary.bin");
    writeFileSync(binary, Buffer.from([0, 1, 2]));
    mkdirSync(join(directory, "folder"));
    const client = await utilityClient();

    for (const path of ["relative.txt", join(directory, "missing.txt"), join(directory, "folder"), binary]) {
      expect((await client.callTool({ name: "read_file", arguments: { path } })).isError).toBe(true);
    }
    await client.close();
  });
});

describe("utility write_file", () => {
  it("writes UTF-8, Unicode, and validated base64 with byte counts", async () => {
    const directory = temporaryDirectory("utility-write-");
    const client = await utilityClient();
    const unicodePath = join(directory, "unicode.txt");
    const binaryPath = join(directory, "binary.bin");

    const unicode = await client.callTool({ name: "write_file", arguments: { path: unicodePath, content: "שלום 🌊" } });
    expect(unicode.structuredContent).toMatchObject({ path: unicodePath, bytesWritten: Buffer.byteLength("שלום 🌊"), encoding: "utf8", overwritten: false });
    expect(readFileSync(unicodePath, "utf8")).toBe("שלום 🌊");

    const binary = await client.callTool({ name: "write_file", arguments: { path: binaryPath, content: "AAEC/w==", encoding: "base64" } });
    expect(binary.structuredContent).toMatchObject({ path: binaryPath, bytesWritten: 4, encoding: "base64", overwritten: false });
    expect(readFileSync(binaryPath)).toEqual(Buffer.from([0, 1, 2, 255]));
    await client.close();
  });

  it("preserves existing modes and creates new files with sane permissions", async () => {
    const directory = temporaryDirectory("utility-mode-");
    const executable = join(directory, "run.sh");
    const ordinary = join(directory, "ordinary.txt");
    const created = join(directory, "created.txt");
    writeFileSync(executable, "old\n");
    writeFileSync(ordinary, "old\n");
    chmodSync(executable, 0o755);
    chmodSync(ordinary, 0o644);
    const client = await utilityClient();

    await client.callTool({ name: "write_file", arguments: { path: executable, content: "new\n", overwrite: true } });
    await client.callTool({ name: "write_file", arguments: { path: ordinary, content: "new\n", overwrite: true } });
    await client.callTool({ name: "write_file", arguments: { path: created, content: "new\n" } });

    expect(statSync(executable).mode & 0o777).toBe(0o755);
    expect(statSync(ordinary).mode & 0o777).toBe(0o644);
    expect(statSync(created).mode & 0o111).toBe(0);
    expect(statSync(created).mode & 0o600).toBe(0o600);
    await client.close();
  });

  it("rejects malformed base64, existing files, missing parents, and relative paths", async () => {
    const directory = temporaryDirectory("utility-write-");
    const existing = join(directory, "existing.txt");
    writeFileSync(existing, "old");
    const client = await utilityClient();

    for (const arguments_ of [
      { path: join(directory, "bad.bin"), content: "not base64!", encoding: "base64" },
      { path: existing, content: "new" },
      { path: join(directory, "missing", "new.txt"), content: "new" },
      { path: "relative.txt", content: "new" },
    ]) {
      expect((await client.callTool({ name: "write_file", arguments: arguments_ })).isError).toBe(true);
    }
    const replaced = await client.callTool({ name: "write_file", arguments: { path: existing, content: "new", overwrite: true } });
    expect(replaced.structuredContent).toMatchObject({ bytesWritten: 3, overwritten: true });
    expect(readFileSync(existing, "utf8")).toBe("new");
    await client.close();
  });
});
