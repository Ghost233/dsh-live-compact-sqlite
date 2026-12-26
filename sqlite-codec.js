import * as zlib from "node:zlib";
import { sqliteOptions } from "./settings.js";

const MAX = 64 * 1024 * 1024;

export function encodeBody(bytes) {
  if (bytes.length < 1024 || bytes.length > MAX || !sqliteOptions().sqliteZstd ||
      !zlib.zstdCompressSync || !zlib.zstdDecompressSync) return bytes;
  try {
    const packed = zlib.zstdCompressSync(bytes);
    if (packed.length < bytes.length) return packed;
  } catch { /* Optional compression must not prevent capture. */ }
  return bytes;
}

// Legacy blobs always have their logical length, even if they start with zstd magic.
// Callers verify length and SHA-256 against the original after decoding.
export function decodeBody({ body, bytes }) {
  const data = body instanceof Uint8Array
    ? Buffer.from(body.buffer, body.byteOffset, body.byteLength) : Buffer.from(body);
  if (data.length === bytes) return data;
  if (Number.isSafeInteger(bytes) && bytes <= MAX && data.length >= 4 && data.length < bytes &&
      data.readUInt32LE(0) === 0xfd2fb528) {
    return zlib.zstdDecompressSync(data, { maxOutputLength: bytes });
  }
  return data;
}
