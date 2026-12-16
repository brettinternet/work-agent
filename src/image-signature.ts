import type { ImageMediaType } from "./agent.ts";

export const IMAGE_MEDIA_TYPES: ReadonlySet<ImageMediaType> = new Set<ImageMediaType>([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export const SVG_MEDIA_TYPE = "image/svg+xml";

export type HeifMediaType = "image/heic" | "image/heif";

export const HEIF_MEDIA_TYPES: ReadonlySet<HeifMediaType> = new Set<HeifMediaType>([
  "image/heic",
  "image/heif",
]);

const HEIF_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "mif1",
  "msf1",
  "heif",
  "heim",
  "heis",
  "hevm",
  "hevs",
]);

export function isImageMediaType(value: string): value is ImageMediaType {
  return IMAGE_MEDIA_TYPES.has(value as ImageMediaType);
}

export function isHeifMediaType(value: string): value is HeifMediaType {
  return HEIF_MEDIA_TYPES.has(value as HeifMediaType);
}

export function validateImageSignature(data: Uint8Array, mediaType: ImageMediaType): void {
  const startsWith = (...bytes: number[]) => bytes.every((byte, index) => data[index] === byte);
  const valid =
    (mediaType === "image/png" && startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) ||
    (mediaType === "image/jpeg" && startsWith(0xff, 0xd8, 0xff)) ||
    (mediaType === "image/gif" &&
      (startsWith(0x47, 0x49, 0x46, 0x38, 0x37, 0x61) ||
        startsWith(0x47, 0x49, 0x46, 0x38, 0x39, 0x61))) ||
    (mediaType === "image/webp" &&
      startsWith(0x52, 0x49, 0x46, 0x46) &&
      data[8] === 0x57 &&
      data[9] === 0x45 &&
      data[10] === 0x42 &&
      data[11] === 0x50);
  if (!valid) throw new Error(`content does not match ${mediaType}`);
}

function readAsciiFourCC(data: Uint8Array, offset: number): string {
  return String.fromCharCode(
    data[offset]!,
    data[offset + 1]!,
    data[offset + 2]!,
    data[offset + 3]!,
  );
}

export function validateHeifSignature(data: Uint8Array, mediaType: HeifMediaType): void {
  if (data.byteLength < 16) {
    throw new Error(`content does not match ${mediaType}`);
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const boxSize = view.getUint32(0, false);
  const boxType = readAsciiFourCC(data, 4);
  if (boxType !== "ftyp" || boxSize < 16 || boxSize > data.byteLength || boxSize % 4 !== 0) {
    throw new Error(`content does not match ${mediaType}`);
  }

  const majorBrand = readAsciiFourCC(data, 8);
  if (HEIF_BRANDS.has(majorBrand)) return;

  const scanEnd = Math.min(boxSize, 512);
  for (let offset = 16; offset + 4 <= scanEnd; offset += 4) {
    if (HEIF_BRANDS.has(readAsciiFourCC(data, offset))) return;
  }

  throw new Error(`content does not match ${mediaType}`);
}
