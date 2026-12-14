import {
  getMimeType,
  parseHashtreeAttachment,
  toSafeBlobMimeType,
} from "@iris/nostr-content/embeds";
import type { BlossomServer, Hash, HashTree, Store } from "@hashtree/core";
import { fetchActiveP2PBlock } from "./p2pBlockBridge";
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

let blossomServersOverride: readonly (string | BlossomServer)[] | undefined;
let cachedTreePromise: Promise<HashTree> | null = null;
const objectUrlCache = new Map<string, ResolvedHashtreeMedia>();
const inflightLoads = new Map<string, Promise<ResolvedHashtreeMedia>>();

export function resolveMediaReadBlossomServers(options?: {
  blossomServers?: readonly (string | BlossomServer)[];
  envRaw?: string | null;
}): BlossomServer[] {
  const override = options?.blossomServers ?? blossomServersOverride;
  if (override !== undefined) {
    const resolved: BlossomServer[] = [];
    for (const entry of override) {
      if (typeof entry === "string") {
        const trimmed = entry.trim().replace(/\/+$/, "");
        if (trimmed) resolved.push({ url: trimmed, read: true, write: false });
      } else if (entry && entry.read !== false && entry.url.trim()) {
        resolved.push({ ...entry, url: entry.url.trim().replace(/\/+$/, ""), read: true });
      }
    }
    return resolved;
  }
  const envRaw =
    options?.envRaw !== undefined
      ? options.envRaw
      : ((import.meta.env?.VITE_BLOSSOM_SERVERS ?? null) as string | null);
  if (envRaw !== null) {
    if (!envRaw.trim()) return [];
    return parseBlossomServers(envRaw).filter((s) => s.read !== false);
  }
  return DEFAULT_MEDIA_BLOSSOM_SERVERS.map((url) => ({ url, read: true, write: false }));
}

export function setHashtreeMediaBlossomServers(
  servers: readonly (string | BlossomServer)[] | undefined
): void {
  blossomServersOverride = servers;
  cachedTreePromise = null;
}

export function resetHashtreeMediaForTests(): void {
  blossomServersOverride = undefined;
  cachedTreePromise = null;
  for (const item of objectUrlCache.values()) {
    URL.revokeObjectURL(item.url);
  }
  objectUrlCache.clear();
  inflightLoads.clear();
}

async function getMediaHashTree(
  explicitBlossomServers?: readonly (string | BlossomServer)[]
): Promise<HashTree> {
  const buildTree = async () => {
    const { BlossomStore, HashTree: TreeCtor } = await import("@hashtree/core");
    const servers = resolveMediaReadBlossomServers({
      blossomServers: explicitBlossomServers,
    });
    const blossomStore = servers.length > 0 ? new BlossomStore({ servers }) : null;
    const store: Store = {
      async get(hash: Hash): Promise<Uint8Array | null> {
        const fromP2P = await fetchActiveP2PBlock(hash);
        if (fromP2P) return fromP2P;
        if (!blossomStore) return null;
        return blossomStore.get(hash);
      },
      async has(hash: Hash): Promise<boolean> {
        return blossomStore ? blossomStore.has(hash) : false;
      },
      async put(hash: Hash, data: Uint8Array): Promise<boolean> {
        return blossomStore ? blossomStore.put(hash, data) : false;
      },
      async delete(hash: Hash): Promise<boolean> {
        return blossomStore ? blossomStore.delete(hash) : false;
      },
    };
    return new TreeCtor({ store });
  };
  if (explicitBlossomServers !== undefined) {
    return buildTree();
  }
  if (!cachedTreePromise) {
    cachedTreePromise = buildTree();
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
 * attachment via active FIPS P2P peers first, then Blossom (unless Blossom servers are empty),
 * into a safe same-origin `blob:` URL (SVG/HTML downgraded to `application/octet-stream`
 * via `toSafeBlobMimeType`, matching `iris-social`).
 */
export async function loadHashtreeObjectUrl(
  raw: string,
  options?: { blossomServers?: readonly (string | BlossomServer)[] }
): Promise<ResolvedHashtreeMedia> {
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
    const tree = await getMediaHashTree(options?.blossomServers);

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
