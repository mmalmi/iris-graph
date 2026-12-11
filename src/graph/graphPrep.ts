// Pure, worker-safe TypedArray preparation helpers shared between `graphWorker` and `webglRenderer`.
// Pre-building painter draw order and importance-sorted edge buffers off-main eliminates large
// O(N)/O(E) bursts on the UI thread when loading or switching 100k–259k+ graphs.

/**
 * O(N) counting sort producing painter's draw order: farthest follow hops first (6 -> 0),
 * then lowest-to-highest follower hubs on top so close & prominent stars render crisply above distant leaves.
 */
export function buildPainterDrawOrder(
  nodeCount: number,
  distances: Uint8Array,
  followerCounts: Uint32Array
): Uint32Array {
  const DIST_BUCKETS = 7; // 0..5 + 6 for 6+/unreachable
  const FOLLOWER_BUCKETS = 64;
  const TOTAL_BUCKETS = DIST_BUCKETS * FOLLOWER_BUCKETS;
  const counts = new Uint32Array(TOTAL_BUCKETS);
  const keys = new Uint16Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    const d = distances[i];
    const distBucket = d >= 6 ? 0 : 6 - d;
    const fc = followerCounts[i];
    const fBucket = fc === 0 ? 0 : Math.min(63, Math.floor(Math.log2(fc + 1) * 4));
    const key = distBucket * FOLLOWER_BUCKETS + fBucket;
    keys[i] = key;
    counts[key]++;
  }
  const offsets = new Uint32Array(TOTAL_BUCKETS);
  let acc = 0;
  for (let b = 0; b < TOTAL_BUCKETS; b++) {
    offsets[b] = acc;
    acc += counts[b];
  }
  const order = new Uint32Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    order[offsets[keys[i]]++] = i;
  }
  return order;
}

/**
 * Linear O(E) importance bucket-sort for large graphs (`edgeCount > 45_000`) keeping
 * `edges`, `edgeFlags`, and `edgeDistances` strictly aligned in place (bucket 0 = root/1° mutual,
 * bucket 7 = faintest 4°+ non-mutual).
 */
export function sortEdgesByImportance(
  edges: Uint32Array,
  edgeFlags: Uint8Array,
  edgeDistances: Uint8Array,
  nodeDistances: Uint8Array,
  edgeCount: number
): void {
  if (edgeCount <= 45_000) return;
  const bucketCount = 8;
  const counts = new Uint32Array(bucketCount);
  const edgeScores = new Uint8Array(edgeCount);
  for (let e = 0; e < edgeCount; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    const minD = nodeDistances[u] < nodeDistances[v] ? nodeDistances[u] : nodeDistances[v];
    const isMutual = (edgeFlags[e] & 1) !== 0 ? 1 : 0;
    const bucket =
      minD === 0
        ? 0
        : minD === 1
          ? isMutual
            ? 0
            : 1
          : minD === 2
            ? isMutual
              ? 2
              : 3
            : minD === 3
              ? isMutual
                ? 4
                : 5
              : isMutual
                ? 6
                : 7;
    edgeScores[e] = bucket;
    counts[bucket]++;
  }
  const offsets = new Uint32Array(bucketCount);
  let acc = 0;
  for (let b = 0; b < bucketCount; b++) {
    offsets[b] = acc;
    acc += counts[b];
  }
  const sortedEdges = new Uint32Array(edgeCount * 2);
  const sortedFlags = new Uint8Array(edgeCount);
  const sortedDists = new Uint8Array(edgeCount);
  for (let e = 0; e < edgeCount; e++) {
    const dst = offsets[edgeScores[e]]++;
    sortedEdges[dst * 2] = edges[e * 2];
    sortedEdges[dst * 2 + 1] = edges[e * 2 + 1];
    sortedFlags[dst] = edgeFlags[e];
    sortedDists[dst] = edgeDistances[e];
  }
  edges.set(sortedEdges);
  edgeFlags.set(sortedFlags);
  edgeDistances.set(sortedDists);
}
