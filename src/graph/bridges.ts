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

export interface BridgePairsResult {
  /** Flat interleaved [nodeInA, nodeInB, ...] indices, always with clusterIds[nodeInA] === a and clusterIds[nodeInB] === b. */
  pairs: Uint32Array;
  /** Direction per pair: 1 = mutual, 2 = a -> b, 3 = b -> a. */
  dirs: Uint8Array;
  total: number;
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

  allLinks.sort((x, y) => y.strength - x.strength || y.pairs - x.pairs);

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
 * Extract prioritized real cross-community follow pairs between communities `a` and `b`
 * on demand when opening a BridgeCard. Every emitted pair keeps `a`'s member in column 0
 * and `b`'s member in column 1, sorted mutual-first then by combined cross-bridge prominence.
 */
export function extractBridgePairs(
  { edges, edgeFlags }: GraphTopology,
  ids: Uint16Array,
  followerCounts: Uint32Array,
  a: number,
  b: number,
  limit = 160
): BridgePairsResult {
  if (a === b || a < 0 || b < 0) {
    return { pairs: new Uint32Array(0), dirs: new Uint8Array(0), total: 0 };
  }

  // First pass: count cross-bridge degree per participating endpoint so true bridge hubs rank first.
  const crossDeg = new Map<number, number>();
  let total = 0;
  for (let e = 0; e < edgeFlags.length; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    const cu = ids[u];
    const cv = ids[v];
    if (!((cu === a && cv === b) || (cu === b && cv === a))) continue;
    total++;
    const bonus = edgeFlags[e] & 1 ? 2 : 1;
    crossDeg.set(u, (crossDeg.get(u) ?? 0) + bonus);
    crossDeg.set(v, (crossDeg.get(v) ?? 0) + bonus);
  }

  if (total === 0) {
    return { pairs: new Uint32Array(0), dirs: new Uint8Array(0), total: 0 };
  }

  type CandidateRow = { nodeA: number; nodeB: number; dir: 1 | 2 | 3; score: number };
  const byDir: Record<1 | 2 | 3, CandidateRow[]> = { 1: [], 2: [], 3: [] };
  for (let e = 0; e < edgeFlags.length; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    const cu = ids[u];
    const cv = ids[v];
    let nodeA: number;
    let nodeB: number;
    let dir: 1 | 2 | 3;
    if (cu === a && cv === b) {
      nodeA = u;
      nodeB = v;
      dir = edgeFlags[e] & 1 ? 1 : 2;
    } else if (cu === b && cv === a) {
      nodeA = v;
      nodeB = u;
      dir = edgeFlags[e] & 1 ? 1 : 3;
    } else {
      continue;
    }
    const du = crossDeg.get(nodeA) ?? 1;
    const dv = crossDeg.get(nodeB) ?? 1;
    const harmonicCross = (2 * du * dv) / (du + dv);
    const pop = Math.log1p(followerCounts[nodeA] ?? 0) + Math.log1p(followerCounts[nodeB] ?? 0);
    const score = (dir === 1 ? 1.4 : 1.0) * (Math.log1p(harmonicCross) * 18 + pop);
    byDir[dir].push({ nodeA, nodeB, dir, score });
  }

  const pickDiverse = (bucket: CandidateRow[], cap: number): CandidateRow[] => {
    if (bucket.length === 0 || cap <= 0) return [];
    bucket.sort((x, y) => y.score - x.score || x.nodeA - y.nodeA || x.nodeB - y.nodeB);
    const pool = bucket.length > cap * 6 ? bucket.slice(0, cap * 6) : bucket;
    const picked: CandidateRow[] = [];
    const used = new Uint8Array(pool.length);
    const seenA = new Map<number, number>();
    const seenB = new Map<number, number>();
    const want = Math.min(pool.length, cap);
    for (let k = 0; k < want; k++) {
      let bestIdx = -1;
      let bestEff = -1;
      for (let i = 0; i < pool.length; i++) {
        if (used[i]) continue;
        const r = pool[i];
        const penalty = 1 + (seenA.get(r.nodeA) ?? 0) * 1.15 + (seenB.get(r.nodeB) ?? 0) * 1.15;
        const eff = r.score / penalty;
        if (eff > bestEff) {
          bestEff = eff;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;
      used[bestIdx] = 1;
      const chosen = pool[bestIdx];
      picked.push(chosen);
      seenA.set(chosen.nodeA, (seenA.get(chosen.nodeA) ?? 0) + 1);
      seenB.set(chosen.nodeB, (seenB.get(chosen.nodeB) ?? 0) + 1);
    }
    return picked;
  };

  const outCap = Math.min(total, Math.max(1, limit));
  // Reserve balanced representation for every active direction so All / ↔ / → / ← tabs all populate cleanly.
  const baseMutual = Math.min(byDir[1].length, Math.ceil(outCap * 0.44));
  const baseAToB = Math.min(byDir[2].length, Math.floor(outCap * 0.28));
  const baseBToA = Math.min(byDir[3].length, Math.floor(outCap * 0.28));
  let rem = outCap - (baseMutual + baseAToB + baseBToA);
  let cap1 = baseMutual;
  let cap2 = baseAToB;
  let cap3 = baseBToA;
  if (rem > 0 && byDir[1].length > cap1) {
    const add = Math.min(rem, byDir[1].length - cap1);
    cap1 += add;
    rem -= add;
  }
  if (rem > 0 && byDir[2].length > cap2) {
    const add = Math.min(rem, byDir[2].length - cap2);
    cap2 += add;
    rem -= add;
  }
  if (rem > 0 && byDir[3].length > cap3) {
    const add = Math.min(rem, byDir[3].length - cap3);
    cap3 += add;
    rem -= add;
  }

  const picked1 = pickDiverse(byDir[1], cap1);
  const picked2 = pickDiverse(byDir[2], cap2);
  const picked3 = pickDiverse(byDir[3], cap3);
  const selected = [...picked1, ...picked2, ...picked3];

  const pairs = new Uint32Array(selected.length * 2);
  const dirs = new Uint8Array(selected.length);
  for (let i = 0; i < selected.length; i++) {
    pairs[i * 2] = selected[i].nodeA;
    pairs[i * 2 + 1] = selected[i].nodeB;
    dirs[i] = selected[i].dir;
  }
  return { pairs, dirs, total };
}
