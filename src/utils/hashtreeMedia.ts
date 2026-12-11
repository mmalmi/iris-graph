import {
  getMimeType,
  parseHashtreeAttachment,
  toSafeBlobMimeType,
} from "@iris/nostr-content/embeds";
import type { HashTree } from "@hashtree/core";
import { parseBlossomServers } from "./profileSearch";

const MAX_HASHTREE_MEDIA_BYTES = 32 * 1024 * 1024;
const MAX_OBJECT_URL_CACHE = 48;
const DEFAULT_MEDIA_BLOSSOM_SERVERS = [
  "https://cdn.iris.to",
  "https://blossom.primal.net",
] as const;

export interface ResolvedHashtreeMedia {
  url: string;
  filename: string;
  mimeType: string;
}

let cachedTreePromise: Promise<HashTree> | null = null;
const objectUrlCache = new Map<string, ResolvedHashtreeMedia>();
const inflightLoads = new Map<string, Promise<ResolvedHashtreeMedia>>();

async function getMediaHashTree(): Promise<HashTree> {
  if (!cachedTreePromise) {
    cachedTreePromise = import("@hashtree/core").then(({ BlossomStore, HashTree: TreeCtor }) => {
      const envRaw = (import.meta.env?.VITE_BLOSSOM_SERVERS ?? null) as string | null;
      const envServers = envRaw
        ? parseBlossomServers(envRaw).filter((s) => s.read !== false)
        : [];
      const servers =
        envServers.length > 0
          ? envServers
          : DEFAULT_MEDIA_BLOSSOM_SERVERS.map((url) => ({ url, read: true, write: false }));
      const store = new BlossomStore({ servers });
      return new TreeCtor({ store });
    });
  }
  return cachedTreePromise;
}

export function sanitizeDownloadFilename(raw: string | undefined): string {
  const cleaned = [...(raw ?? "attachment")]
    .map((char) => {
      const code = char.charCodeAt(0);
      return code < 32 || code === 127 || char === "/" || char === "\\" ? "_" : char;
    })
    .join("")
    .trim();
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "attachment";
}

export function getCachedHashtreeObjectUrl(raw: string): ResolvedHashtreeMedia | null {
  const hit = objectUrlCache.get(raw.trim());
  if (!hit) return null;
  objectUrlCache.delete(raw.trim());
  objectUrlCache.set(raw.trim(), hit);
  return hit;
}

/**
 * Lazily resolve an `htree://nhash1.../filename` or `nhash1.../filename` Hashtree
 * attachment via Blossom into a safe same-origin `blob:` URL (SVG/HTML downgraded
 * to `application/octet-stream` via `toSafeBlobMimeType`, matching `iris-social`).
 */
export async function loadHashtreeObjectUrl(raw: string): Promise<ResolvedHashtreeMedia> {
  const key = raw.trim();
  const cached = getCachedHashtreeObjectUrl(key);
  if (cached) return cached;

  const inflight = inflightLoads.get(key);
  if (inflight) return inflight;

  const pending = (async (): Promise<ResolvedHashtreeMedia> => {
    const parsed = parseHashtreeAttachment(key);
    if (!parsed) {
      throw new Error("Invalid Hashtree attachment");
    }
    const { nhashDecode } = await import("@hashtree/core");
    const rootCid = nhashDecode(parsed.nhash);
    const tree = await getMediaHashTree();

    let targetCid = rootCid;
    if (parsed.path) {
      const resolved = await tree.resolvePath(rootCid, parsed.path).catch(() => null);
      if (resolved?.cid) {
        targetCid = resolved.cid;
      }
    }

    const bytes = await tree.readFile(targetCid, { maxBytes: MAX_HASHTREE_MEDIA_BYTES });
    if (!bytes) {
      throw new Error("Attachment not found");
    }

    const mimeType = toSafeBlobMimeType(getMimeType(parsed.filename));
    const buffer = Uint8Array.from(bytes).buffer;
    const blob = new Blob([buffer], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const result: ResolvedHashtreeMedia = {
      url,
      filename: parsed.filename,
      mimeType,
    };

    if (objectUrlCache.size >= MAX_OBJECT_URL_CACHE) {
      const oldestKey = objectUrlCache.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = objectUrlCache.get(oldestKey);
        objectUrlCache.delete(oldestKey);
        if (oldest) URL.revokeObjectURL(oldest.url);
      }
    }
    objectUrlCache.set(key, result);
    return result;
  })().finally(() => {
    if (inflightLoads.get(key) === pending) {
      inflightLoads.delete(key);
    }
  });

  inflightLoads.set(key, pending);
  return pending;
}
