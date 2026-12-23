import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export interface ExtractedImage {
  data: string;
  mimeType: string;
}

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
};

function isImageBlock(block: unknown): block is { type: "image"; data: string; mimeType?: string } {
  return (
    typeof block === "object" &&
    block !== null &&
    "type" in block &&
    block.type === "image" &&
    "data" in block &&
    typeof block.data === "string" &&
    block.data.length > 0
  );
}

function stripImageData(value: unknown, extracted?: ExtractedImage[]): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = stripImageData(item, extracted);
      if (next.changed) changed = true;
      return next.value;
    });
    return changed ? { value: mapped, changed: true } : { value, changed: false };
  }
  if (value === null || typeof value !== "object") {
    return { value, changed: false };
  }
  if (isImageBlock(value)) {
    extracted?.push({ data: value.data, mimeType: value.mimeType ?? "image/png" });
    return { value: { ...value, data: "[image]" }, changed: true };
  }
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const next = stripImageData(v, extracted);
    if (next.changed) changed = true;
    out[k] = next.value;
  }
  return changed ? { value: out, changed: true } : { value, changed: false };
}

/**
 * Extract base64 image blocks from an EPI tool result (or custom message) and strip any nested
 * base64 image payloads from `details` and `structuredContent` so raw base64 never leaks into
 * tool text or retained snapshots.
 */
export function splitToolResultImages(result: unknown): {
  images: ExtractedImage[];
  result: unknown;
} {
  if (!result || typeof result !== "object") return { images: [], result };
  const record = result as Record<string, unknown>;
  const images: ExtractedImage[] = [];
  let changed = false;

  let nextContent = record.content;
  if (Array.isArray(record.content)) {
    let contentChanged = false;
    const mapped = record.content.map((block) => {
      if (isImageBlock(block)) {
        images.push({ data: block.data, mimeType: block.mimeType ?? "image/png" });
        contentChanged = true;
        return { type: "text", text: "[image]" };
      }
      return block;
    });
    if (contentChanged) {
      nextContent = mapped;
      changed = true;
    }
  }

  let nextStructured = record.structuredContent;
  if (record.structuredContent !== undefined) {
    const stripped = stripImageData(record.structuredContent, images.length === 0 ? images : undefined);
    if (stripped.changed) {
      nextStructured = stripped.value;
      changed = true;
    }
  }

  let nextDetails = record.details;
  if (record.details !== undefined) {
    const stripped = stripImageData(record.details);
    if (stripped.changed) {
      nextDetails = stripped.value;
      changed = true;
    }
  }

  if (!changed) return { images, result };

  return {
    images,
    result: {
      ...record,
      ...(record.content !== undefined ? { content: nextContent } : {}),
      ...(record.structuredContent !== undefined ? { structuredContent: nextStructured } : {}),
      ...(record.details !== undefined ? { details: nextDetails } : {}),
    },
  };
}

function attachmentsDir(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(paseoHome, "paseo-attachments");
}

export async function materializeImageMarkdown(image: ExtractedImage): Promise<string | null> {
  try {
    const buffer = Buffer.from(image.data, "base64");
    if (buffer.length === 0) return null;
    const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 24);
    const ext = MIME_TO_EXT[image.mimeType.toLowerCase()] ?? ".png";
    const dir = attachmentsDir();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const filePath = join(dir, `epi-${hash}${ext}`);
    await writeFile(filePath, buffer, { mode: 0o600 });
    return `![Image](${pathToFileURL(filePath).href})`;
  } catch {
    return null;
  }
}
