import {
  BlossomStore,
  toHex,
  type BlossomServer,
  type CID,
  type Hash,
  type Store,
} from "@hashtree/core";
import {
  HASHTREE_ROOT_KINDS,
  isHashtreeRootKind,
  parseHashtreeRootEvent,
} from "@hashtree/nostr";
import { HashtreeNostrEventReader, type HashtreeNostrRootEntry } from "@hashtree/nostr-pubsub";
import type { NostrEvent, NostrFilter, NostrRuntime, RuntimeSource, RuntimeSubscription } from "nostr-pubsub";
import { verifyEvent } from "nostr-pubsub/verify";
import { fetchActiveP2PBlock } from "./p2pBlockBridge";
import { parseBlossomServers } from "./profileSearch";

export const HASHTREE_INDEX_SOURCE_ID = "hashtree-index";
export const HASHTREE_ARCHIVE_AUTHOR =
  "2431b9cfad1ed9d0e5fb6204931784fab5eb7e77110e29c07a243e772cd34041";
export const HASHTREE_EVENT_INDEX_NAME = "nostr-event-index";
export const DEFAULT_HASHTREE_INDEX_PARTITION = `${HASHTREE_ARCHIVE_AUTHOR}/${HASHTREE_EVENT_INDEX_NAME}`;
export const HASHTREE_INDEX_ROOT_STORAGE_KEY = "iris.graph.hashtreeIndexRoot.v1";

const DEFAULT_INDEX_BLOSSOM_SERVERS = [
  "https://cdn.iris.to",
  "https://blossom.primal.net",
] as const;

const HEX_64 = /^[0-9a-f]{64}$/;
const ROOT_RELAY_FAST_WAIT_MS = 900;
const ROOT_RELAY_COLD_WAIT_MS = 3_500;
const ROOT_RELAY_SETTLE_GRACE_MS = 250;
const DEFAULT_MAX_CACHED_BLOCKS = 384;
const DEFAULT_MAX_CACHED_BYTES = 8 * 1024 * 1024;

/**
 * Cryptographically signed fallback root event for the public `nostr-event-index`
 * published by `HASHTREE_ARCHIVE_AUTHOR`. Verified before use so queries (e.g. cluster
 * notes, profiles, threads, quoted notes) work immediately over Blossom even with zero
 * connected Nostr relays or a cold browser profile.
 */
export const BUNDLED_EVENT_INDEX_ROOT_EVENT: NostrEvent = {
  id: "f933d10b823a495fc5c5a151d7901a139dfbe63c2cf3f71e8bdb962025a24aa2",
  pubkey: "2431b9cfad1ed9d0e5fb6204931784fab5eb7e77110e29c07a243e772cd34041",
  created_at: 1797013692,
  kind: 30064,
  tags: [
    ["d", "nostr-event-index"],
    ["l", "hashtree"],
    ["hash", "09526184031395fd89fd30c9d089cbc67fb4860edeed33d9bf8d07212571c928"],
    ["key", "019a66307391d8ca1b65fc77d7d79e6e49194e1a39647fa4f25cdcd36e17a3711d"],
  ],
  content: "",
  sig: "a795438261c9c2b5f99196dd51a67f730d679d9197eda67a01dd69a00a36c45ffd7753cbb2b972bfe227dc462bd818799d883b770ae3932c31e64fbf5f0a97dd",
};

interface VerifiedRootRecord {
  event: NostrEvent;
  cid: CID;
}

function cloneEvent(event: NostrEvent): NostrEvent {
  return {
    id: event.id,
    pubkey: event.pubkey,
    created_at: event.created_at,
    kind: event.kind,
    tags: Array.isArray(event.tags) ? event.tags.map((t) => [...t]) : [],
    content: event.content,
    sig: event.sig,
  };
}

export function validateSignedIndexRootEvent(
  event: unknown,
  expectedAuthor = HASHTREE_ARCHIVE_AUTHOR,
  expectedTreeName = HASHTREE_EVENT_INDEX_NAME
): VerifiedRootRecord | null {
  if (!event || typeof event !== "object" || Array.isArray(event)) return null;
  const candidate = event as Partial<NostrEvent>;
  if (
    typeof candidate.id !== "string" ||
    typeof candidate.pubkey !== "string" ||
    typeof candidate.kind !== "number" ||
    typeof candidate.created_at !== "number" ||
    typeof candidate.content !== "string" ||
    typeof candidate.sig !== "string" ||
    !Array.isArray(candidate.tags)
  ) {
    return null;
  }
  if (!isHashtreeRootKind(candidate.kind)) return null;
  if (candidate.pubkey.toLowerCase() !== expectedAuthor.toLowerCase()) return null;

  const cloned = cloneEvent(candidate as NostrEvent);
  try {
    if (!verifyEvent(cloned)) return null;
    const parsed = parseHashtreeRootEvent(cloned);
    if (
      !parsed ||
      parsed.visibility !== "public" ||
      parsed.treeName !== expectedTreeName ||
      !parsed.rootCid?.hash
    ) {
      return null;
    }
    return { event: cloned, cid: parsed.rootCid };
  } catch {
    return null;
  }
}

function isNewerRoot(candidate: NostrEvent, current: NostrEvent): boolean {
  if (candidate.created_at !== current.created_at) {
    return candidate.created_at > current.created_at;
  }
  return candidate.id < current.id;
}

function loadCachedRootRecord(): VerifiedRootRecord | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(HASHTREE_INDEX_ROOT_STORAGE_KEY);
    if (!raw) return null;
    return validateSignedIndexRootEvent(JSON.parse(raw));
  } catch {
    return null;
  }
}

function persistRootEvent(event: NostrEvent): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(HASHTREE_INDEX_ROOT_STORAGE_KEY, JSON.stringify(event));
    }
  } catch {
    // Ignore storage quota or restricted storage environments
  }
}

/**
 * Bounded LRU in-memory cache + inflight request coalescing around a backing `Store`
 * (Blossom HTTP), avoiding repeated downloads of B-tree manifests/internal nodes while
 * capping heap usage strictly.
 */
export function createBoundedCachedStore(
  backing: Store,
  options?: { maxBlocks?: number; maxBytes?: number }
): Store {
  const maxBlocks = Math.max(16, options?.maxBlocks ?? DEFAULT_MAX_CACHED_BLOCKS);
  const maxBytes = Math.max(256 * 1024, options?.maxBytes ?? DEFAULT_MAX_CACHED_BYTES);
  const cache = new Map<string, Uint8Array>();
  const inflight = new Map<string, Promise<Uint8Array | null>>();
  let totalBytes = 0;

  const remember = (key: string, data: Uint8Array) => {
    if (data.byteLength > maxBytes / 2) return;
    const existing = cache.get(key);
    if (existing) {
      totalBytes -= existing.byteLength;
      cache.delete(key);
    }
    while ((cache.size >= maxBlocks || totalBytes + data.byteLength > maxBytes) && cache.size > 0) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      const oldVal = cache.get(oldest);
      cache.delete(oldest);
      if (oldVal) totalBytes -= oldVal.byteLength;
    }
    cache.set(key, data);
    totalBytes += data.byteLength;
  };

  return {
    async get(hash: Hash): Promise<Uint8Array | null> {
      const key = toHex(hash);
      const hit = cache.get(key);
      if (hit) {
        cache.delete(key);
        cache.set(key, hit);
        return hit;
      }
      let pending = inflight.get(key);
      if (!pending) {
        pending = backing
          .get(hash)
          .then((data) => {
            if (data) remember(key, data);
            return data;
          })
          .finally(() => {
            if (inflight.get(key) === pending) {
              inflight.delete(key);
            }
          });
        inflight.set(key, pending);
      }
      return pending;
    },
    async put(hash: Hash, data: Uint8Array): Promise<boolean> {
      remember(toHex(hash), data);
      return backing.put(hash, data);
    },
    async has(hash: Hash): Promise<boolean> {
      if (cache.has(toHex(hash))) return true;
      return backing.has(hash);
    },
    async delete(hash: Hash): Promise<boolean> {
      const key = toHex(hash);
      const existing = cache.get(key);
      if (existing) {
        totalBytes -= existing.byteLength;
        cache.delete(key);
      }
      return backing.delete(hash);
    },
  };
}

export function resolveIndexReadBlossomServers(options?: {
  blossomServers?: readonly (string | BlossomServer)[];
  envRaw?: string | null;
}): BlossomServer[] {
  if (options?.blossomServers !== undefined) {
    const resolved: BlossomServer[] = [];
    for (const entry of options.blossomServers) {
      if (typeof entry === "string") {
        const trimmed = entry.trim().replace(/\/+$/, "");
        if (trimmed) resolved.push({ url: trimmed, read: true, write: false });
      } else if (entry && entry.read !== false && entry.url.trim()) {
        resolved.push({ ...entry, url: entry.url.trim().replace(/\/+$/, ""), read: true });
      }
    }
    return resolved;
  }
  const configuredEnv =
    options?.envRaw !== undefined
      ? options.envRaw
      : ((import.meta.env?.VITE_BLOSSOM_SERVERS ?? null) as string | null);
  if (configuredEnv !== null) {
    if (!configuredEnv.trim()) return [];
    return parseBlossomServers(configuredEnv).filter((s) => s.read !== false);
  }
  return DEFAULT_INDEX_BLOSSOM_SERVERS.map((url) => ({ url, read: true, write: false }));
}

export function createDefaultIndexBlossomStore(options?: {
  blossomServers?: readonly (string | BlossomServer)[];
  envRaw?: string | null;
}): Store {
  const servers = resolveIndexReadBlossomServers(options);
  const blossomStore = servers.length > 0 ? new BlossomStore({ servers }) : null;
  const backing: Store = {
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
  return createBoundedCachedStore(backing);
}

function hexValuesOk(values: unknown): boolean {
  return (
    values === undefined ||
    (Array.isArray(values) &&
      values.length > 0 &&
      values.every((v) => typeof v === "string" && HEX_64.test(v)))
  );
}

function kindsOk(values: unknown): boolean {
  return (
    values === undefined ||
    (Array.isArray(values) &&
      values.length > 0 &&
      values.every((v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 65_535))
  );
}

/**
 * Filter check matching `@hashtree/nostr-pubsub`'s `HashtreeNostrEventReader` capabilities
 * (without NIP-50 search).
 */
export function supportsHashtreeIndexFilter(filter: NostrFilter): boolean {
  if (filter.search !== undefined) return false;
  if (!hexValuesOk(filter.ids) || !hexValuesOk(filter.authors)) return false;
  if (!kindsOk(filter.kinds)) return false;
  if (filter.since !== undefined && (!Number.isSafeInteger(filter.since) || filter.since < 0)) {
    return false;
  }
  if (filter.until !== undefined && (!Number.isSafeInteger(filter.until) || filter.until < 0)) {
    return false;
  }
  if (filter.limit !== undefined && (!Number.isSafeInteger(filter.limit) || filter.limit < 0)) {
    return false;
  }
  for (const [key, values] of Object.entries(filter)) {
    if (!key.startsWith("#")) continue;
    if (!Array.isArray(values) || values.length === 0) return false;
    if (values.some((v) => typeof v !== "string")) return false;
    if ((key === "#e" || key === "#p") && values.some((v) => typeof v !== "string" || !HEX_64.test(v))) {
      return false;
    }
  }
  return true;
}

export interface ManagedHashtreeIndexSource {
  source: RuntimeSource;
  ingestRootEvent: (event: NostrEvent) => boolean;
  getCurrentRootEvent: () => NostrEvent | null;
  close: () => void;
}

export interface CreateHashtreeIndexSourceOptions {
  runtime?: NostrRuntime | null;
  store?: Store;
  blossomServers?: readonly (string | BlossomServer)[];
  expectedAuthor?: string;
  initialRootEvent?: NostrEvent | null;
  useBundledFallback?: boolean;
}

let sharedBlossomStore: Store | null = null;
let sharedLatestRoot: VerifiedRootRecord | null = null;
let initializedSharedRoot = false;

function ensureSharedRootSeed(useBundledFallback = true): VerifiedRootRecord | null {
  if (!initializedSharedRoot) {
    initializedSharedRoot = true;
    const cached = loadCachedRootRecord();
    if (cached) sharedLatestRoot = cached;
    if (useBundledFallback) {
      const bundled = validateSignedIndexRootEvent(BUNDLED_EVENT_INDEX_ROOT_EVENT);
      if (bundled && (!sharedLatestRoot || isNewerRoot(bundled.event, sharedLatestRoot.event))) {
        sharedLatestRoot = bundled;
      }
    }
  }
  return sharedLatestRoot;
}

/**
 * Accept a signed kind-30064 `nostr-event-index` root event (e.g. from relays or FIPS P2P),
 * verify its Schnorr signature and publisher pubkey, and update the in-memory + persisted root.
 */
export function ingestSharedHashtreeIndexRootEvent(event: NostrEvent): boolean {
  const verified = validateSignedIndexRootEvent(event);
  if (!verified) return false;
  if (!sharedLatestRoot || isNewerRoot(verified.event, sharedLatestRoot.event)) {
    sharedLatestRoot = verified;
    persistRootEvent(verified.event);
    return true;
  }
  return false;
}

/**
 * Create a `nostr-pubsub` `RuntimeSource` backed by `@hashtree/nostr-pubsub`'s
 * `HashtreeNostrEventReader` so `NostrRuntime` transparently queries the signed
 * Hashtree Nostr event index alongside (or completely without) Nostr relays.
 */
export function createHashtreeNostrIndexSource(
  options: CreateHashtreeIndexSourceOptions = {}
): ManagedHashtreeIndexSource {
  const useBundled = options.useBundledFallback !== false;
  const expectedAuthor = options.expectedAuthor ?? HASHTREE_ARCHIVE_AUTHOR;
  const store =
    options.store ??
    (options.blossomServers !== undefined
      ? createDefaultIndexBlossomStore({ blossomServers: options.blossomServers })
      : (sharedBlossomStore ??= createDefaultIndexBlossomStore()));

  let localLatest: VerifiedRootRecord | null = null;
  if (options.initialRootEvent !== undefined) {
    localLatest = options.initialRootEvent
      ? validateSignedIndexRootEvent(options.initialRootEvent, expectedAuthor)
      : null;
  } else {
    localLatest = ensureSharedRootSeed(useBundled);
  }

  let rootSub: RuntimeSubscription | null = null;
  let relayRefreshAttempted = false;
  let relayRefreshPromise: Promise<void> | null = null;
  let closed = false;

  const acceptRootEvent = (event: NostrEvent, persist = true): boolean => {
    const verified = validateSignedIndexRootEvent(event, expectedAuthor);
    if (!verified) return false;
    if (!localLatest || isNewerRoot(verified.event, localLatest.event)) {
      localLatest = verified;
      if (options.initialRootEvent === undefined) {
        if (!sharedLatestRoot || isNewerRoot(verified.event, sharedLatestRoot.event)) {
          sharedLatestRoot = verified;
        }
        if (persist) persistRootEvent(verified.event);
      }
      return true;
    }
    return false;
  };

  const ensureRelayRootWatch = async (signal?: AbortSignal): Promise<void> => {
    const rt = options.runtime;
    if (closed || !rt) return;
    const relayCount = rt.getRelayStats().length;
    if (relayCount === 0) return;
    if (relayRefreshAttempted) {
      if (relayRefreshPromise) {
        await Promise.race([
          relayRefreshPromise,
          new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            const onAbort = () => resolve();
            signal?.addEventListener("abort", onAbort, { once: true });
            void relayRefreshPromise?.finally(() => {
              signal?.removeEventListener("abort", onAbort);
            });
          }),
        ]);
      }
      return;
    }

    relayRefreshAttempted = true;
    const waitMs = localLatest ? ROOT_RELAY_FAST_WAIT_MS : ROOT_RELAY_COLD_WAIT_MS;
    relayRefreshPromise = new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      try {
        rootSub = rt.subscribe(
          [
            {
              kinds: [...HASHTREE_ROOT_KINDS],
              authors: [expectedAuthor],
              "#d": [HASHTREE_EVENT_INDEX_NAME],
              limit: 4,
            },
          ],
          {
            onEvent: (ev) => {
              if (closed) return;
              acceptRootEvent(ev, true);
              done();
            },
            onEose: () => done(),
            onError: () => {},
          },
          {
            sources: [],
            cache: "network-only",
            isolated: true,
            localEcho: false,
            deadline: Date.now() + waitMs,
            settle: {
              sources: Math.max(1, relayCount - 1),
              graceMs: ROOT_RELAY_SETTLE_GRACE_MS,
            },
          }
        );
      } catch {
        done();
      }
    }).finally(() => {
      relayRefreshPromise = null;
    });

    await relayRefreshPromise;
  };

  const reader = new HashtreeNostrEventReader({
    sourceId: HASHTREE_INDEX_SOURCE_ID,
    store,
    roots: {
      async snapshot(ctx): Promise<HashtreeNostrRootEntry[]> {
        if (options.initialRootEvent === undefined && sharedLatestRoot) {
          if (!localLatest || isNewerRoot(sharedLatestRoot.event, localLatest.event)) {
            localLatest = sharedLatestRoot;
          }
        }
        await ensureRelayRootWatch(ctx?.signal);
        if (!localLatest) {
          return [];
        }
        return [
          {
            partitionId: DEFAULT_HASHTREE_INDEX_PARTITION,
            root: localLatest.cid,
          },
        ];
      },
    },
  });

  const source: RuntimeSource = {
    id: HASHTREE_INDEX_SOURCE_ID,
    durable: true,
    supports(filters: NostrFilter[]): boolean {
      return filters.length > 0 && filters.some(supportsHashtreeIndexFilter);
    },
    async query(filters, queryOptions) {
      if (closed) return { events: [], complete: false };
      const supported = filters.filter(supportsHashtreeIndexFilter);
      if (supported.length === 0) return { events: [], complete: true };
      try {
        const report = await reader.query(supported, queryOptions);
        const foundDefault = report.partitions.some(
          (p) => p.partitionId === DEFAULT_HASHTREE_INDEX_PARTITION && p.status !== "unavailable"
        );
        return {
          events: report.events,
          complete: report.complete && foundDefault,
        };
      } catch {
        // Offline / Blossom unreachable / aborted: degrade cleanly without throwing unhandled errors.
        return { events: [], complete: false };
      }
    },
  };

  return {
    source,
    ingestRootEvent: (ev) => acceptRootEvent(ev, true),
    getCurrentRootEvent: () => localLatest?.event ?? null,
    close: () => {
      closed = true;
      rootSub?.close();
      rootSub = null;
    },
  };
}
