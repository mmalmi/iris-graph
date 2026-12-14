import type { BlossomServer, Hash, Store } from "@hashtree/core";
import { parseBlossomServers } from "./profileSearch";

export type P2PBlockFetcher = (
  hash: Hash,
  signal?: AbortSignal
) => Promise<Uint8Array | null>;

let activeP2PBlockFetcher: P2PBlockFetcher | null = null;

export function registerActiveP2PBlockFetcher(
  fetcher: P2PBlockFetcher | null,
  expectedCurrent?: P2PBlockFetcher | null
): void {
  if (expectedCurrent !== undefined && activeP2PBlockFetcher !== expectedCurrent) return;
  activeP2PBlockFetcher = fetcher;
}

export async function fetchActiveP2PBlock(
  hash: Hash,
  signal?: AbortSignal
): Promise<Uint8Array | null> {
  const fetcher = activeP2PBlockFetcher;
  if (!fetcher || signal?.aborted) return null;
  try {
    return await fetcher(hash, signal);
  } catch {
    return null;
  }
}

export function resolveReadBlossomServers(
  defaults: readonly string[],
  override?: readonly (string | BlossomServer)[],
  envRaw?: string | null
): BlossomServer[] {
  if (override !== undefined) {
    const out: BlossomServer[] = [];
    for (const entry of override) {
      const url = (typeof entry === "string" ? entry : entry?.read !== false ? entry.url : "").trim().replace(/\/+$/, "");
      if (url) out.push(typeof entry === "string" ? { url, read: true, write: false } : { ...entry, url, read: true });
    }
    return out;
  }
  const raw = envRaw !== undefined ? envRaw : ((import.meta.env?.VITE_BLOSSOM_SERVERS ?? null) as string | null);
  if (raw !== null) return raw.trim() ? parseBlossomServers(raw).filter((s) => s.read !== false) : [];
  return defaults.map((url) => ({ url, read: true, write: false }));
}

export function wrapP2PBackingStore(blossomStore: Store | null): Store {
  return {
    get: async (hash: Hash) => (await fetchActiveP2PBlock(hash)) ?? (blossomStore ? blossomStore.get(hash) : null),
    has: async (hash: Hash) => (blossomStore ? blossomStore.has(hash) : false),
    put: async (hash: Hash, data: Uint8Array) => (blossomStore ? blossomStore.put(hash, data) : false),
    delete: async (hash: Hash) => (blossomStore ? blossomStore.delete(hash) : false),
  };
}
