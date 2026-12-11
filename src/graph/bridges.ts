import type { GraphTopology } from "../worker/compactGraph";

export interface CommunityBridge {
  a: number;
  b: number;
  pairs: number;
  mutual: number;
  /** An actual follow across the two communities, oriented from source to target. */
  source: number;
  target: number;
  strength: number;
}

/** Aggregate once per graph, never on a camera change. A reciprocal pair counts once. */
export function communityBridges(
  { edges, edgeFlags }: GraphTopology,
  ids: Uint16Array,
  sizes: Uint32Array,
  slotLimit: number
): CommunityBridge[] {
  const count = Math.min(sizes.length, slotLimit);
  if (count < 2) return [];
  const pairs = new Uint32Array(count * count);
  const mutual = new Uint32Array(pairs.length);
  const volume = new Uint32Array(count);
  const example = new Uint32Array(pairs.length);
  const crossDegree = new Uint32Array(ids.length);
  for (let e = 0; e < edgeFlags.length; e++) {
    const u = edges[e * 2], v = edges[e * 2 + 1];
    const a = ids[u], b = ids[v];
    if (a === b || a >= count || b >= count) continue;
    const k = Math.min(a, b) * count + Math.max(a, b);
    pairs[k]++;
    volume[a]++;
    volume[b]++;
    if (edgeFlags[e] & 1) {
      mutual[k]++;
      crossDegree[u]++;
      crossDegree[v]++;
    }
    example[k] = e;
  }
  // Prefer an actual mutual pair whose two endpoints both have cross-group ties.
  const best = new Float64Array(pairs.length);
  for (let e = 0; e < edgeFlags.length; e++) {
    if (!(edgeFlags[e] & 1)) continue;
    const u = edges[e * 2], v = edges[e * 2 + 1];
    const a = ids[u], b = ids[v];
    if (a === b || a >= count || b >= count) continue;
    const k = Math.min(a, b) * count + Math.max(a, b);
    const score = crossDegree[u] * crossDegree[v] / (crossDegree[u] + crossDegree[v]);
    if (score > best[k]) {
      best[k] = score;
      example[k] = e;
    }
  }

  const links: CommunityBridge[] = [];
  for (let a = 0; a < count; a++) {
    if (sizes[a] < 4) continue;
    for (let b = a + 1; b < count; b++) {
      const k = a * count + b;
      if (sizes[b] < 4 || pairs[k] < 3) continue;
      // Normalize by both groups' external volume so a small, closely tied
      // pair can still stand out beside two very large communities.
      const strength = pairs[k] / Math.sqrt(volume[a] * volume[b]) * Math.log1p(pairs[k]);
      const e = example[k];
      links.push({
        a, b, pairs: pairs[k], mutual: mutual[k],
        source: edges[2 * e], target: edges[2 * e + 1], strength,
      });
    }
  }
  links.sort((x, y) => y.strength - x.strength);
  const used = new Uint8Array(count);
  const visible: CommunityBridge[] = [];
  for (const link of links) {
    if (used[link.a] >= 5 || used[link.b] >= 5) continue;
    used[link.a]++;
    used[link.b]++;
    visible.push(link);
    if (visible.length === 36) break;
  }
  return visible;
}
