import type { GraphTopology } from "../worker/compactGraph";

export interface CommunityBridge {
  a: number;
  b: number;
  pairs: number;
  mutual: number;
  aToB: number;
  bToA: number;
  strength: number;
}

export interface BridgeMembersResult {
  /** Unique participating node indices, interleaved between cluster `a` and `b` and ranked by cross-bridge prominence. */
  members: Uint32Array;
  /** Bitmask of cross-bridge directions each member participates in: 1 = mutual, 2 = a -> b, 4 = b -> a. */
  masks: Uint8Array;
  /** Exact unique member counts across the full bridge (before `limit` cap). */
  totalAll: number;
  totalMutual: number;
  totalAToB: number;
  totalBToA: number;
  /** Exact edge counts across the full bridge. */
  pairs: number;
  mutual: number;
  aToB: number;
  bToA: number;
}

/**
 * Aggregate cross-community follow connections once per graph (never on camera changes).
 * Keeps up to `perClusterLimit` strongest neighbor bridges per community so any hovered or
 * active cluster can reveal its real connections without cluttering the global overview.
 */
export function computeCommunityBridges(
  { edges, edgeFlags }: GraphTopology,
  ids: Uint16Array,
  sizes: Uint32Array,
  slotLimit: number,
  perClusterLimit = 6
): CommunityBridge[] {
  const count = Math.min(sizes.length, slotLimit);
  if (count < 2) return [];

  const totalCells = count * count;
  const pairs = new Uint32Array(totalCells);
  const mutual = new Uint32Array(totalCells);
  const aToB = new Uint32Array(totalCells);
  const bToA = new Uint32Array(totalCells);
  const volume = new Uint32Array(count);

  for (let e = 0; e < edgeFlags.length; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    const cu = ids[u];
    const cv = ids[v];
    if (cu === cv || cu >= count || cv >= count) continue;
    const lo = cu < cv ? cu : cv;
    const hi = cu < cv ? cv : cu;
    const k = lo * count + hi;
    pairs[k]++;
    volume[cu]++;
    volume[cv]++;
    if (edgeFlags[e] & 1) {
      mutual[k]++;
    } else if (cu === lo) {
      aToB[k]++;
    } else {
      bToA[k]++;
    }
  }

  const allLinks: CommunityBridge[] = [];
  for (let a = 0; a < count; a++) {
    if (sizes[a] < 4 || volume[a] === 0) continue;
    for (let b = a + 1; b < count; b++) {
      if (sizes[b] < 4 || volume[b] === 0) continue;
      const k = a * count + b;
      const p = pairs[k];
      if (p < 3) continue;
      // Normalized affinity balanced with log volume so both large and medium communities surface genuine ties.
      const strength = (p / Math.sqrt(volume[a] * volume[b])) * Math.log1p(p);
      allLinks.push({
        a,
        b,
        pairs: p,
        mutual: mutual[k],
        aToB: aToB[k],
        bToA: bToA[k],
        strength,
      });
    }
  }

  allLinks.sort((x, y) => y.mutual - x.mutual || y.pairs - x.pairs || y.strength - x.strength);

  // Retain each cluster's top `perClusterLimit` connections (union across clusters, deduplicated).
  const byClusterCount = new Uint8Array(count);
  const kept: CommunityBridge[] = [];
  for (let i = 0; i < allLinks.length; i++) {
    const link = allLinks[i];
    if (byClusterCount[link.a] >= perClusterLimit && byClusterCount[link.b] >= perClusterLimit) {
      continue;
    }
    byClusterCount[link.a]++;
    byClusterCount[link.b]++;
    kept.push(link);
  }
  return kept;
}

/**
 * Extract unique participating bridge members between communities `a` and `b` on demand
 * when opening a BridgeCard. Ranks members on both sides by cross-bridge strength,
 * guarantees coverage across mutual / a->b / b->a directions, and interleaves `a` and `b`
 * so both connected clusters appear fairly in the horizontal People strip and Posts feed.
 */
export function extractBridgeMembers(
  { edges, edgeFlags }: GraphTopology,
  ids: Uint16Array,
  followerCounts: Uint32Array,
  a: number,
  b: number,
  limit = 600
): BridgeMembersResult {
  const empty: BridgeMembersResult = {
    members: new Uint32Array(0),
    masks: new Uint8Array(0),
    totalAll: 0,
    totalMutual: 0,
    totalAToB: 0,
    totalBToA: 0,
    pairs: 0,
    mutual: 0,
    aToB: 0,
    bToA: 0,
  };
  if (a === b || a < 0 || b < 0) return empty;

  interface NodeAcc {
    idx: number;
    side: 0 | 1;
    mask: number;
    deg: number;
    mutualDeg: number;
  }

  const accByNode = new Map<number, NodeAcc>();
  let pairs = 0;
  let mutual = 0;
  let aToB = 0;
  let bToA = 0;

  const touch = (idx: number, side: 0 | 1, bit: number, isMutual: boolean) => {
    let acc = accByNode.get(idx);
    if (!acc) {
      acc = { idx, side, mask: 0, deg: 0, mutualDeg: 0 };
      accByNode.set(idx, acc);
    }
    acc.mask |= bit;
    acc.deg += isMutual ? 2 : 1;
    if (isMutual) acc.mutualDeg++;
  };

  for (let e = 0; e < edgeFlags.length; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    const cu = ids[u];
    const cv = ids[v];
    let nodeA: number;
    let nodeB: number;
    let bit: number;
    const isMutual = (edgeFlags[e] & 1) !== 0;
    if (cu === a && cv === b) {
      nodeA = u;
      nodeB = v;
      bit = isMutual ? 1 : 2;
    } else if (cu === b && cv === a) {
      nodeA = v;
      nodeB = u;
      bit = isMutual ? 1 : 4;
    } else {
      continue;
    }
    pairs++;
    if (bit === 1) mutual++;
    else if (bit === 2) aToB++;
    else bToA++;
    touch(nodeA, 0, bit, isMutual);
    touch(nodeB, 1, bit, isMutual);
  }

  if (pairs === 0) return empty;

  interface ScoredMember {
    idx: number;
    side: 0 | 1;
    mask: number;
    score: number;
  }

  let totalMutual = 0;
  let totalAToB = 0;
  let totalBToA = 0;
  const sideA: ScoredMember[] = [];
  const sideB: ScoredMember[] = [];

  for (const acc of accByNode.values()) {
    if (acc.mask & 1) totalMutual++;
    if (acc.mask & 2) totalAToB++;
    if (acc.mask & 4) totalBToA++;
    const score =
      Math.log1p(acc.deg) * 20 +
      Math.log1p(acc.mutualDeg) * 14 +
      Math.log1p(followerCounts[acc.idx] ?? 0) * 1.4;
    const item: ScoredMember = { idx: acc.idx, side: acc.side, mask: acc.mask, score };
    if (acc.side === 0) sideA.push(item);
    else sideB.push(item);
  }

  const cmp = (x: ScoredMember, y: ScoredMember) => y.score - x.score || x.idx - y.idx;
  sideA.sort(cmp);
  sideB.sort(cmp);

  // Interleave A and B so both clusters are equally represented at every prefix length.
  const interleaved: ScoredMember[] = [];
  const maxSide = Math.max(sideA.length, sideB.length);
  for (let i = 0; i < maxSide; i++) {
    if (i < sideA.length) interleaved.push(sideA[i]);
    if (i < sideB.length) interleaved.push(sideB[i]);
  }

  const cap = Math.min(interleaved.length, Math.max(1, limit));
  let selected: ScoredMember[];
  if (interleaved.length <= cap) {
    selected = interleaved;
  } else {
    // Ensure each present direction (mutual, a->b, b->a) retains strong representation inside the cap.
    const pickedSet = new Set<number>();
    const chosen: ScoredMember[] = [];
    const addByBit = (bit: number, quota: number) => {
      let added = 0;
      for (let i = 0; i < interleaved.length && added < quota; i++) {
        const m = interleaved[i];
        if ((m.mask & bit) === 0 || pickedSet.has(m.idx)) continue;
        pickedSet.add(m.idx);
        chosen.push(m);
        added++;
      }
    };
    addByBit(1, Math.floor(cap * 0.5));
    addByBit(2, Math.floor(cap * 0.25));
    addByBit(4, Math.floor(cap * 0.25));
    for (let i = 0; i < interleaved.length && chosen.length < cap; i++) {
      const m = interleaved[i];
      if (pickedSet.has(m.idx)) continue;
      pickedSet.add(m.idx);
      chosen.push(m);
    }
    // Preserve natural interleaved rank order
    const order = new Map<number, number>();
    for (let i = 0; i < interleaved.length; i++) order.set(interleaved[i].idx, i);
    chosen.sort((x, y) => (order.get(x.idx) ?? 0) - (order.get(y.idx) ?? 0));
    selected = chosen;
  }

  const members = new Uint32Array(selected.length);
  const masks = new Uint8Array(selected.length);
  for (let i = 0; i < selected.length; i++) {
    members[i] = selected[i].idx;
    masks[i] = selected[i].mask;
  }

  return {
    members,
    masks,
    totalAll: accByNode.size,
    totalMutual,
    totalAToB,
    totalBToA,
    pairs,
    mutual,
    aToB,
    bToA,
  };
}
