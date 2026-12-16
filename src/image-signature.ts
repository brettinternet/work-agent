import type { ImageMediaType } from "./agent.ts";

export const IMAGE_MEDIA_TYPES: ReadonlySet<ImageMediaType> = new Set<ImageMediaType>([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export function isImageMediaType(value: string): value is ImageMediaType {
  return IMAGE_MEDIA_TYPES.has(value as ImageMediaType);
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
