import { mkdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { MAX_IMAGE_BYTES, MAX_SOURCE_IMAGE_BYTES, validateSourceImageSize } from "../src/images/reader.js";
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

async function writeSmallImage(path: string, format: "png" | "jpeg" | "webp"): Promise<void> {
  const image = sharp({ create: { width: 1, height: 1, channels: 3, background: { r: 32, g: 96, b: 160 } } });
  if (format === "png") await image.png().toFile(path);
  else if (format === "jpeg") await image.jpeg().toFile(path);
  else await image.webp().toFile(path);
}

async function writeNoisyPng(path: string, width: number, height: number): Promise<void> {
  const pixels = Buffer.alloc(width * height * 3);
  let seed = 0x12345678;
  for (let index = 0; index < pixels.length; index += 1) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    pixels[index] = seed & 0xff;
  }
  await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toFile(path);
}

function imageContent(result: unknown): { type: "image"; mimeType: string; data: string } {
  return (result as any).content.find((item: any) => item.type === "image");
}

describe("utility read_image", () => {
  it("describes automatic optimization and exposes the Utility tools", async () => {
    const client = await utilityClient();

    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).toEqual(["run_command", "search", "read_image", "read_file", "write_file", "health"]);
    expect(tools.find((tool) => tool.name === "read_image")).toMatchObject({
      name: "read_image",
      description: "Return a PNG, JPEG, or WebP local image as native MCP image content. Large images are automatically re-encoded and resized as needed to fit the 1 MiB MCP image response budget.",
    });
    expect(Object.keys((tools.find((tool) => tool.name === "read_image")!.inputSchema as any).properties)).toEqual(["path"]);
    await client.close();
  });

  it.each(["png", "jpeg", "webp"] as const)("re-encodes small %s sources as native MCP image content", async (extension) => {
    const path = join(temporaryDirectory("utility-image-"), `photo.${extension}`);
    await writeSmallImage(path, extension);
    const original = readFileSync(path);
    const client = await utilityClient();

    const result = await client.callTool({ name: "read_image", arguments: { path } });
    const image = imageContent(result);
    const returned = Buffer.from(image.data, "base64");

    expect(image).toMatchObject({ type: "image", mimeType: "image/webp", data: expect.any(String) });
    expect(returned.length).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    expect(returned.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(returned.subarray(8, 12).toString("ascii")).toBe("WEBP");
    expect(result.structuredContent).toMatchObject({
      path,
      originalBytes: original.length,
      originalWidth: 1,
      originalHeight: 1,
      mimeType: "image/webp",
      byteSize: returned.length,
      width: 1,
      height: 1,
      resized: false,
      reencoded: true,
    });
    expect(readFileSync(path).equals(original)).toBe(true);
    await client.close();
  });

  it("accepts a reasonable source over 1 MiB and optimizes it to the response limit", async () => {
    const path = join(temporaryDirectory("utility-image-"), "large.png");
    await writeNoisyPng(path, 800, 600);
    const original = readFileSync(path);
    expect(original.length).toBeGreaterThan(MAX_IMAGE_BYTES);
    expect(original.length).toBeLessThanOrEqual(MAX_SOURCE_IMAGE_BYTES);
    const client = await utilityClient();

    const result = await client.callTool({ name: "read_image", arguments: { path } });
    const image = imageContent(result);
    const returned = Buffer.from(image.data, "base64");
    const metadata = result.structuredContent as any;

    expect(result.isError).toBeUndefined();
    expect(image).toMatchObject({ type: "image", mimeType: "image/webp" });
    expect(returned.length).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    expect(returned.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(returned.subarray(8, 12).toString("ascii")).toBe("WEBP");
    expect(metadata).toMatchObject({
      path,
      originalMimeType: "image/png",
      originalBytes: original.length,
      originalWidth: 800,
      originalHeight: 600,
      mimeType: "image/webp",
      byteSize: returned.length,
      reencoded: true,
    });
    expect(metadata.width).toBeLessThanOrEqual(metadata.originalWidth);
    expect(metadata.height).toBeLessThanOrEqual(metadata.originalHeight);
    expect(metadata.resized).toBe(metadata.width < metadata.originalWidth || metadata.height < metadata.originalHeight);
    expect(metadata.width / metadata.height).toBeCloseTo(metadata.originalWidth / metadata.originalHeight, 3);
    expect(readFileSync(path).equals(original)).toBe(true);
    await client.close();
  });

  it("checks the source safety cap before reading pathological files", async () => {
    const path = join(temporaryDirectory("utility-image-"), "pathological.png");
    writeFileSync(path, Buffer.alloc(0));
    truncateSync(path, MAX_SOURCE_IMAGE_BYTES + 1);
    const client = await utilityClient();

    const result = await client.callTool({ name: "read_image", arguments: { path } });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: {
        code: "image_too_large",
        message: `Image source is too large for read_image: ${MAX_SOURCE_IMAGE_BYTES + 1} bytes. Maximum source size is ${MAX_SOURCE_IMAGE_BYTES} bytes (50 MiB).`,
        details: { path, sizeBytes: MAX_SOURCE_IMAGE_BYTES + 1, maxBytes: MAX_SOURCE_IMAGE_BYTES },
      },
    });
    expect((result as any).content.some((item: any) => item.type === "image")).toBe(false);
    await client.close();
  });

  it("validates supported, missing, directory, and corrupt image paths", async () => {
    const directory = temporaryDirectory("utility-image-");
    const unsupported = join(directory, "image.txt");
    const corrupt = join(directory, "image.png");
    writeFileSync(unsupported, "not an image");
    writeFileSync(corrupt, "not a PNG");
    mkdirSync(join(directory, "folder"));
    const client = await utilityClient();

    for (const path of ["relative.png", join(directory, "missing.png"), join(directory, "folder"), unsupported, corrupt]) {
      expect((await client.callTool({ name: "read_image", arguments: { path } })).isError).toBe(true);
    }
    await client.close();
  });

  it("keeps the response limit and source cap distinct", () => {
    expect(MAX_IMAGE_BYTES).toBe(1 * 1024 * 1024);
    expect(MAX_SOURCE_IMAGE_BYTES).toBe(50 * 1024 * 1024);
    expect(() => validateSourceImageSize("/tmp/image.png", MAX_SOURCE_IMAGE_BYTES)).not.toThrow();
  });
});
