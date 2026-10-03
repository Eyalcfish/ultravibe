import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";
import sharp, { type Metadata } from "sharp";
import { BridgeError } from "../types/public-api.js";

const sourceMimeTypes: Record<string, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

const extensionMimeTypes: Record<string, string> = {
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

export const MAX_IMAGE_BYTES = 1 * 1024 * 1024;
export const MAX_SOURCE_IMAGE_BYTES = 50 * 1024 * 1024;

const OUTPUT_QUALITY = 90;
const OUTPUT_MIME_TYPE = "image/webp";

export type ImageResult = {
  path: string;
  originalMimeType: string;
  originalBytes: number;
  originalWidth: number;
  originalHeight: number;
  mimeType: string;
  byteSize: number;
  width: number;
  height: number;
  resized: boolean;
  reencoded: boolean;
  data: string;
};

export function validateSourceImageSize(path: string, sizeBytes: number): void {
  if (sizeBytes > MAX_SOURCE_IMAGE_BYTES) {
    throw new BridgeError(
      "image_too_large",
      `Image source is too large for read_image: ${sizeBytes} bytes. Maximum source size is ${MAX_SOURCE_IMAGE_BYTES} bytes (50 MiB).`,
      { path, sizeBytes, maxBytes: MAX_SOURCE_IMAGE_BYTES },
    );
  }
}

export async function readImage(path: string): Promise<ImageResult> {
  if (!isAbsolute(path)) {
    throw new BridgeError("image_path_not_absolute", "path must be an absolute path", { path });
  }

  let stats: Awaited<ReturnType<typeof stat>>;
  try {
    stats = await stat(path);
  } catch (error) {
    throw new BridgeError("image_path_not_found", "image path does not exist or could not be read", { path, error: String(error) });
  }
  if (!stats.isFile()) throw new BridgeError("image_path_invalid", "path must point to an image file", { path });
  validateSourceImageSize(path, stats.size);

  const expectedMimeType = extensionMimeTypes[extname(path).toLowerCase()];
  if (!expectedMimeType) throw new BridgeError("image_format_unsupported", "image format is not supported", { path });

  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    throw new BridgeError("image_path_not_found", "image file could not be read", { path, error: String(error) });
  }
  validateSourceImageSize(path, bytes.length);

  const metadata = await readMetadata(bytes, path);
  const originalMimeType = sourceMimeTypes[metadata.format ?? ""];
  if (!originalMimeType || originalMimeType !== expectedMimeType) {
    throw new BridgeError("image_format_unsupported", "image format is not supported or does not match the file extension", { path });
  }
  if (!metadata.width || !metadata.height) invalidImage(path);

  const originalWidth = metadata.width;
  const originalHeight = metadata.height;
  let outputFormat: "webp" | "jpeg" = "webp";
  let encoded: Buffer;

  try {
    encoded = await encode(bytes, outputFormat);
  } catch {
    outputFormat = "jpeg";
    try {
      encoded = await encode(bytes, outputFormat);
    } catch {
      invalidImage(path);
    }
  }

  let width = originalWidth;
  let height = originalHeight;
  let resized = false;
  while (encoded.length > MAX_IMAGE_BYTES) {
    if (width === 1 && height === 1) {
      throw new BridgeError("image_too_large", "Image could not be optimized within the MCP image response limit", { path, byteSize: encoded.length, maxBytes: MAX_IMAGE_BYTES });
    }

    const scale = Math.max(0.5, Math.min(0.9, Math.sqrt(MAX_IMAGE_BYTES / encoded.length) * 0.9));
    const nextWidth = Math.max(1, Math.round(width * scale));
    const nextHeight = Math.max(1, Math.round(height * scale));
    const unchanged = nextWidth === width && nextHeight === height;
    width = unchanged ? Math.max(1, width - 1) : nextWidth;
    height = unchanged ? Math.max(1, height - 1) : nextHeight;
    encoded = await encode(bytes, outputFormat, width, height);
    resized = true;
  }

  const outputMetadata = await readMetadata(encoded, path);
  if (!outputMetadata.width || !outputMetadata.height) invalidImage(path);

  return {
    path,
    originalMimeType,
    originalBytes: bytes.length,
    originalWidth,
    originalHeight,
    mimeType: outputFormat === "webp" ? OUTPUT_MIME_TYPE : "image/jpeg",
    byteSize: encoded.length,
    width: outputMetadata.width,
    height: outputMetadata.height,
    resized,
    reencoded: true,
    data: encoded.toString("base64"),
  };
}

async function encode(bytes: Buffer, format: "webp" | "jpeg", width?: number, height?: number): Promise<Buffer> {
  let image = sharp(bytes, { failOn: "error" });
  if (width !== undefined && height !== undefined) image = image.resize({ width, height, fit: "inside", withoutEnlargement: true });
  if (format === "webp") return image.webp({ quality: OUTPUT_QUALITY, effort: 4 }).toBuffer();
  return image.flatten({ background: "#ffffff" }).jpeg({ quality: OUTPUT_QUALITY, mozjpeg: true }).toBuffer();
}

async function readMetadata(bytes: Buffer, path: string): Promise<Metadata> {
  try {
    return await sharp(bytes, { failOn: "error" }).metadata();
  } catch {
    invalidImage(path);
  }
}

function invalidImage(path: string): never {
  throw new BridgeError("image_invalid", "image is invalid or corrupt", { path });
}
