import { stripNostrReferencePrefix } from "@iris/nostr-content/references";
import type { NostrEvent } from "nostr-pubsub";
import * as nip19 from "nostr-tools/nip19";
import {
  getKnownEvent,
  getKnownEventByAddress,
  primeKnownEvent,
} from "./cardRouteStack";
import {
  fetchEventByAddress,
  fetchEventsByIds,
  type NostrEventAddress,
} from "./liveNostr";
import { settingsStore } from "./settings";

const HEX_64 = /^[0-9a-f]{64}$/i;
const BATCH_DEBOUNCE_MS = 35;
const MAX_BATCH_IDS = 40;
const MISS_TTL_MS = 45_000;
const MAX_MISS_CACHE = 400;

export type DecodedEventRef =
  | {
      kind: "id";
      cacheKey: string;
      eventId: string;
      authorHint?: string;
      relaysHint?: string[];
    }
  | {
      kind: "address";
      cacheKey: string;
      address: NostrEventAddress;
      authorHint: string;
      relaysHint?: string[];
    };

export interface ReferencedNoteResult {
  status: "loading" | "found" | "not-found";
  event: NostrEvent | null;
}

function sanitizeRelayHints(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    if (typeof r !== "string") continue;
    const trimmed = r.trim().replace(/\/+$/, "");
    if (!/^wss?:\/\//i.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 4) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Decode a NIP-19 `note1...`, `nevent1...`, `naddr1...` (with optional `nostr:` prefix)
 * or 64-hex event ID into a normalized lookup descriptor.
 */
export function decodeEventReference(rawRef: string): DecodedEventRef | null {
  const trimmed = stripNostrReferencePrefix(rawRef);
  if (!trimmed) return null;

  if (HEX_64.test(trimmed)) {
    const eventId = trimmed.toLowerCase();
    return { kind: "id", cacheKey: `id:${eventId}`, eventId };
  }

  try {
    const decoded = nip19.decode(trimmed);
    if (decoded.type === "note" && typeof decoded.data === "string" && HEX_64.test(decoded.data)) {
      const eventId = decoded.data.toLowerCase();
      return { kind: "id", cacheKey: `id:${eventId}`, eventId };
    }
    if (decoded.type === "nevent" && decoded.data?.id && HEX_64.test(decoded.data.id)) {
      const eventId = decoded.data.id.toLowerCase();
      const authorHint =
        typeof decoded.data.author === "string" && HEX_64.test(decoded.data.author)
          ? decoded.data.author.toLowerCase()
          : undefined;
      const relaysHint = sanitizeRelayHints(decoded.data.relays);
      return {
        kind: "id",
        cacheKey: `id:${eventId}`,
        eventId,
        ...(authorHint ? { authorHint } : {}),
        ...(relaysHint ? { relaysHint } : {}),
      };
    }
    if (
      decoded.type === "naddr" &&
      decoded.data?.pubkey &&
      HEX_64.test(decoded.data.pubkey) &&
      typeof decoded.data.kind === "number" &&
      Number.isSafeInteger(decoded.data.kind)
    ) {
      const pubkey = decoded.data.pubkey.toLowerCase();
      const kind = decoded.data.kind;
      const identifier = typeof decoded.data.identifier === "string" ? decoded.data.identifier : "";
      const relaysHint = sanitizeRelayHints(decoded.data.relays);
      return {
        kind: "address",
        cacheKey: `addr:${kind}:${pubkey}:${identifier}`,
        address: { kind, pubkey, identifier },
        authorHint: pubkey,
        ...(relaysHint ? { relaysHint } : {}),
      };
    }
  } catch {
    return null;
  }

  return null;
}

export function getCachedReferencedNote(rawRef: string): NostrEvent | null {
  const decoded = decodeEventReference(rawRef);
  if (!decoded) return null;
  if (decoded.kind === "id") {
    return getKnownEvent(decoded.eventId);
  }
  return getKnownEventByAddress(
    decoded.address.kind,
    decoded.address.pubkey,
    decoded.address.identifier
  );
}

const missCache = new Map<string, number>();

function isRecentlyMissed(cacheKey: string): boolean {
  const expiresAt = missCache.get(cacheKey);
  if (expiresAt === undefined) return false;
  if (Date.now() > expiresAt) {
    missCache.delete(cacheKey);
    return false;
  }
  return true;
}

function rememberMiss(cacheKey: string): void {
  if (missCache.has(cacheKey)) {
    missCache.delete(cacheKey);
  } else if (missCache.size >= MAX_MISS_CACHE) {
    const oldest = missCache.keys().next().value;
    if (oldest !== undefined) missCache.delete(oldest);
  }
  missCache.set(cacheKey, Date.now() + MISS_TTL_MS);
}

type Listener = (result: ReferencedNoteResult) => void;

interface PendingIdQueue {
  relays?: string[];
  listenersById: Map<string, Set<Listener>>;
  timer: ReturnType<typeof setTimeout> | null;
}

const pendingIdQueues = new Map<string, PendingIdQueue>();
const inflightById = new Map<string, Set<Listener>>();
const inflightByAddress = new Map<string, Set<Listener>>();

function resolveHintRelays(relaysHint?: readonly string[]): string[] | undefined {
  if (!relaysHint || relaysHint.length === 0) return undefined;
  const active = settingsStore.getActiveRelays();
  const activeSet = new Set(active);
  const extras = relaysHint.filter((r) => !activeSet.has(r));
  if (extras.length === 0) return undefined;
  return Array.from(new Set([...extras, ...active])).slice(0, 8);
}

function flushIdQueue(queueKey: string): void {
  const queue = pendingIdQueues.get(queueKey);
  if (!queue) return;
  if (queue.timer !== null) {
    clearTimeout(queue.timer);
    queue.timer = null;
  }

  const batchIds: string[] = [];
  const batchListeners = new Map<string, Set<Listener>>();
  for (const [id, listeners] of queue.listenersById) {
    queue.listenersById.delete(id);
    if (listeners.size === 0) continue;
    batchIds.push(id);
    batchListeners.set(id, listeners);
    let inflight = inflightById.get(id);
    if (!inflight) {
      inflight = new Set();
      inflightById.set(id, inflight);
    }
    for (const fn of listeners) inflight.add(fn);
    if (batchIds.length >= MAX_BATCH_IDS) break;
  }

  if (queue.listenersById.size === 0) {
    pendingIdQueues.delete(queueKey);
  } else {
    queue.timer = setTimeout(() => flushIdQueue(queueKey), 0);
  }

  if (batchIds.length === 0) return;

  const delivered = new Set<string>();
  const deliverFound = (id: string, ev: NostrEvent) => {
    if (delivered.has(id)) return;
    delivered.add(id);
    missCache.delete(`id:${id}`);
    primeKnownEvent(ev);
    const listeners = inflightById.get(id);
    if (listeners) {
      inflightById.delete(id);
      for (const fn of listeners) {
        fn({ status: "found", event: ev });
      }
    }
  };

  const req = fetchEventsByIds(batchIds, {
    ...(queue.relays ? { relays: queue.relays } : {}),
    timeoutMs: 4_500,
    onUpdate: (foundMap) => {
      for (const [id, ev] of foundMap) {
        deliverFound(id, ev);
      }
    },
  });

  void req.promise.then((foundMap) => {
    for (const [id, ev] of foundMap) {
      deliverFound(id, ev);
    }
    for (const id of batchIds) {
      if (delivered.has(id)) continue;
      const cached = getKnownEvent(id);
      if (cached) {
        deliverFound(id, cached);
        continue;
      }
      rememberMiss(`id:${id}`);
      const listeners = inflightById.get(id);
      if (listeners) {
        inflightById.delete(id);
        for (const fn of listeners) {
          fn({ status: "not-found", event: null });
        }
      }
    }
  });
}

/**
 * Subscribe to resolution of an inline quoted Nostr event (`note1...`, `nevent1...`,
 * `naddr1...`, or hex ID). Delivers synchronously on cache hit, coalesces concurrent
 * ID lookups into batched relay/Hashtree requests, and returns an unsubscribe handle.
 */
export function watchReferencedNote(
  rawRef: string,
  onUpdate: Listener,
  options?: { relaysHint?: readonly string[] }
): () => void {
  const decoded = decodeEventReference(rawRef);
  if (!decoded) {
    onUpdate({ status: "not-found", event: null });
    return () => {};
  }

  const cached =
    decoded.kind === "id"
      ? getKnownEvent(decoded.eventId)
      : getKnownEventByAddress(
          decoded.address.kind,
          decoded.address.pubkey,
          decoded.address.identifier
        );
  if (cached) {
    onUpdate({ status: "found", event: cached });
    return () => {};
  }

  if (isRecentlyMissed(decoded.cacheKey)) {
    onUpdate({ status: "not-found", event: null });
    return () => {};
  }

  let active = true;
  const wrapped: Listener = (result) => {
    if (active) onUpdate(result);
  };

  const mergedHintRelays = resolveHintRelays(options?.relaysHint ?? decoded.relaysHint);

  if (decoded.kind === "id") {
    const id = decoded.eventId;
    const existingInflight = inflightById.get(id);
    if (existingInflight) {
      existingInflight.add(wrapped);
      return () => {
        active = false;
        existingInflight.delete(wrapped);
      };
    }

    const queueKey = mergedHintRelays ? mergedHintRelays.join("\0") : "";
    let queue = pendingIdQueues.get(queueKey);
    if (!queue) {
      queue = {
        relays: mergedHintRelays,
        listenersById: new Map(),
        timer: null,
      };
      pendingIdQueues.set(queueKey, queue);
    }
    let set = queue.listenersById.get(id);
    if (!set) {
      set = new Set();
      queue.listenersById.set(id, set);
    }
    set.add(wrapped);

    if (queue.listenersById.size >= MAX_BATCH_IDS) {
      flushIdQueue(queueKey);
    } else if (queue.timer === null) {
      queue.timer = setTimeout(() => flushIdQueue(queueKey), BATCH_DEBOUNCE_MS);
    }

    return () => {
      active = false;
      set?.delete(wrapped);
      inflightById.get(id)?.delete(wrapped);
    };
  }

  // Addressable event (`naddr1...`)
  const key = decoded.cacheKey;
  const existingAddr = inflightByAddress.get(key);
  if (existingAddr) {
    existingAddr.add(wrapped);
    return () => {
      active = false;
      existingAddr.delete(wrapped);
    };
  }

  const listeners = new Set<Listener>([wrapped]);
  inflightByAddress.set(key, listeners);
  const req = fetchEventByAddress(decoded.address, {
    ...(mergedHintRelays ? { relays: mergedHintRelays } : {}),
    timeoutMs: 4_500,
  });

  void req.promise.then((ev) => {
    const activeListeners = inflightByAddress.get(key);
    inflightByAddress.delete(key);
    if (ev) {
      missCache.delete(key);
      primeKnownEvent(ev);
      if (activeListeners) {
        for (const fn of activeListeners) fn({ status: "found", event: ev });
      }
    } else {
      rememberMiss(key);
      if (activeListeners) {
        for (const fn of activeListeners) fn({ status: "not-found", event: null });
      }
    }
  });

  return () => {
    active = false;
    listeners.delete(wrapped);
    if (listeners.size === 0) {
      inflightByAddress.delete(key);
      req.cancel();
    }
  };
}

export function clearReferencedNoteCache(): void {
  missCache.clear();
  for (const queue of pendingIdQueues.values()) {
    if (queue.timer !== null) clearTimeout(queue.timer);
  }
  pendingIdQueues.clear();
  inflightById.clear();
  inflightByAddress.clear();
}
