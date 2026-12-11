import type { RelationsPage, RelationUserItem } from "../worker/protocol";

export function nextShuffleSeed(prev = 0): number {
  const next = ((Math.random() * 0xffffffff) >>> 0) || 1;
  return next === prev ? ((prev + 1) >>> 0) || 1 : next;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic in-place Fisher-Yates shuffle for a Uint32Array index buffer. */
export function deterministicShuffleUint32InPlace(values: Uint32Array, seed: number): Uint32Array {
  const normalized = Math.trunc(seed) >>> 0;
  if (normalized === 0 || values.length <= 1) return values;
  const rand = createMulberry32(normalized);
  for (let i = values.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = values[i]!;
    values[i] = values[j]!;
    values[j] = tmp;
  }
  return values;
}

/** Deterministic Fisher-Yates copy for generic arrays (leaves input untouched). */
export function deterministicShuffleCopy<T>(items: readonly T[], seed: number): T[] {
  const copy = items.slice();
  const normalized = Math.trunc(seed) >>> 0;
  if (normalized === 0 || copy.length <= 1) return copy;
  const rand = createMulberry32(normalized);
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

/** Paginate a list of people with optional deterministic shuffle for infinite horizontal strips. */
export function paginateRelationItems(
  items: readonly RelationUserItem[],
  offset: number,
  limit: number,
  shuffleSeed = 0
): RelationsPage {
  const total = items.length;
  if (total === 0 || offset >= total || limit <= 0) {
    return { items: [], total, hasMore: false };
  }
  const ordered = shuffleSeed !== 0 ? deterministicShuffleCopy(items, shuffleSeed) : items;
  const start = Math.max(0, Math.trunc(offset));
  const end = Math.min(total, start + Math.max(1, Math.trunc(limit)));
  return {
    items: ordered.slice(start, end),
    total,
    hasMore: end < total,
  };
}
