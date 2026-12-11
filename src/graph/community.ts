// Fast deterministic multi-level Louvain community detection for visual subgraphs.
// Excludes root star edges during clustering so the perspective root doesn't collapse
// distinct communities into one giant blob, preserves all detected communities without
// forced consolidation, and records root's weighted neighbor mix across communities.

export interface CommunityResult {
  clusterIds: Uint16Array;
  clusterCount: number;
  clusterSizes: Uint32Array;
  /** Fine-grained Louvain sub-communities nested inside `clusterIds` for galaxy substructure. */
  subClusterIds: Uint32Array;
  subClusterCount: number;
  rootClusterIds: Uint16Array;
  rootClusterShares: Float32Array;
}

export interface RootClusterBreakdown {
  primaryCluster: number;
  rootClusterIds: Uint16Array;
  rootClusterShares: Float32Array;
}

export function computeRootClusterShares(
  edges: Uint32Array,
  edgeFlags: Uint8Array,
  rootIndex: number,
  clusterIds: Uint16Array,
  nodeCount: number,
  eligibleMask?: Uint8Array | Uint32Array
): RootClusterBreakdown {
  if (rootIndex < 0 || rootIndex >= nodeCount) {
    return {
      primaryCluster: 0,
      rootClusterIds: new Uint16Array(0),
      rootClusterShares: new Float32Array(0),
    };
  }

  const E = edges.length >>> 1;
  const rootVotes = new Map<number, number>();
  let totalVotes = 0;

  for (let e = 0; e < E; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    let other = -1;
    if (u === rootIndex) other = v;
    else if (v === rootIndex) other = u;
    if (other < 0 || other === rootIndex || other >= nodeCount) continue;
    if (eligibleMask && eligibleMask[other] === 0) continue;
    const c = clusterIds[other];
    const w = (edgeFlags[e] & 1) ? 2 : 1;
    rootVotes.set(c, (rootVotes.get(c) ?? 0) + w);
    totalVotes += w;
  }

  if (totalVotes <= 0 || rootVotes.size === 0) {
    const fallback = clusterIds[rootIndex] ?? 0;
    return {
      primaryCluster: fallback,
      rootClusterIds: new Uint16Array([fallback]),
      rootClusterShares: new Float32Array([1]),
    };
  }

  const rankedVotes = [...rootVotes.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const rootClusterIds = new Uint16Array(rankedVotes.length);
  const rootClusterShares = new Float32Array(rankedVotes.length);
  for (let i = 0; i < rankedVotes.length; i++) {
    rootClusterIds[i] = rankedVotes[i][0];
    rootClusterShares[i] = rankedVotes[i][1] / totalVotes;
  }

  return {
    primaryCluster: rankedVotes[0][0],
    rootClusterIds,
    rootClusterShares,
  };
}

export function detectCommunities(
  nodeCount: number,
  edges: Uint32Array,
  edgeFlags: Uint8Array,
  rootIndex: number,
  resolution = 1.12,
  onProgress?: (progress: number) => void
): CommunityResult {
  const clusterIds = new Uint16Array(nodeCount);
  if (nodeCount <= 1) {
    onProgress?.(1);
    return {
      clusterIds,
      clusterCount: nodeCount > 0 ? 1 : 0,
      clusterSizes: nodeCount > 0 ? new Uint32Array([nodeCount]) : new Uint32Array(0),
      subClusterIds: new Uint32Array(nodeCount),
      subClusterCount: nodeCount > 0 ? 1 : 0,
      rootClusterIds: nodeCount > 0 ? new Uint16Array([0]) : new Uint16Array(0),
      rootClusterShares: nodeCount > 0 ? new Float32Array([1]) : new Float32Array(0),
    };
  }

  const E = edges.length >>> 1;
  const rawDeg = new Uint32Array(nodeCount);
  const hasRootEdge = new Uint8Array(nodeCount);
  for (let e = 0; e < E; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    if (u === v || u >= nodeCount || v >= nodeCount) continue;
    if (u === rootIndex) {
      hasRootEdge[v] = 1;
      continue;
    }
    if (v === rootIndex) {
      hasRootEdge[u] = 1;
      continue;
    }
    rawDeg[u]++;
    rawDeg[v]++;
  }

  const start = new Uint32Array(nodeCount + 1);
  const attenuation = new Float64Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    start[i + 1] = start[i] + rawDeg[i];
    attenuation[i] = Math.pow(Math.max(1, rawDeg[i]), -0.18);
  }

  const nbr = new Uint32Array(start[nodeCount]);
  const wArr = new Float32Array(start[nodeCount]);
  const cur = start.slice();
  const kNode = new Float64Array(nodeCount);
  let twoM = 0;

  for (let e = 0; e < E; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    if (u === v || u === rootIndex || v === rootIndex || u >= nodeCount || v >= nodeCount) continue;
    const isMutual = (edgeFlags[e] & 1) !== 0;
    // Mutual edges carry stronger community signal; gentle hub attenuation prevents
    // global celebrity accounts from merging otherwise distinct clusters.
    const w = (isMutual ? 2.5 : 1.0) * attenuation[u] * attenuation[v];
    nbr[cur[u]] = v;
    wArr[cur[u]] = w;
    cur[u]++;
    nbr[cur[v]] = u;
    wArr[cur[v]] = w;
    cur[v]++;
    kNode[u] += w;
    kNode[v] += w;
    twoM += 2 * w;
  }

  if (twoM <= 0) {
    return {
      clusterIds,
      clusterCount: 1,
      clusterSizes: new Uint32Array([nodeCount]),
      subClusterIds: new Uint32Array(nodeCount),
      subClusterCount: 1,
      rootClusterIds: new Uint16Array([0]),
      rootClusterShares: new Float32Array([1]),
    };
  }

  let curN = nodeCount;
  let curStart = start;
  let curNbr = nbr;
  let curW = wArr;
  let curK = kNode;
  const nodeToCur = new Int32Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) nodeToCur[i] = i;
  let fineSubSnapshot: Int32Array | null = null;
  let fineSubCount = 0;

  const invTwoM = 1 / twoM;
  onProgress?.(0.08);
  for (let level = 0; level < 4; level++) {
    const cOf = new Int32Array(curN);
    const sigmaTot = new Float64Array(curN);
    for (let i = 0; i < curN; i++) {
      cOf[i] = i;
      sigmaTot[i] = curK[i];
    }

    const commW = new Float64Array(curN);
    const touched = new Int32Array(curN);
    let anyMoved = false;

    for (let pass = 0; pass < 16; pass++) {
      let moved = 0;
      for (let i = 0; i < curN; i++) {
        const s = curStart[i];
        const end = curStart[i + 1];
        // A vertex already in its only neighbor's community has no other candidate.
        if (s === end || (s + 1 === end && cOf[i] === cOf[curNbr[s]])) continue;
        const ki = curK[i];
        const origC = cOf[i];
        sigmaTot[origC] -= ki;

        let tLen = 0;
        for (let p = s; p < end; p++) {
          const j = curNbr[p];
          const cj = cOf[j];
          if (commW[cj] === 0) touched[tLen++] = cj;
          commW[cj] += curW[p];
        }

        const penalty = resolution * ki * invTwoM;
        let bestC = origC;
        let bestGain = commW[origC] - sigmaTot[origC] * penalty;
        for (let t = 0; t < tLen; t++) {
          const c = touched[t];
          const gain = commW[c] - sigmaTot[c] * penalty;
          commW[c] = 0;
          if (gain > bestGain + 1e-12 || (Math.abs(gain - bestGain) <= 1e-12 && c < bestC)) {
            bestGain = gain;
            bestC = c;
          }
        }

        cOf[i] = bestC;
        sigmaTot[bestC] += ki;
        if (bestC !== origC) {
          moved++;
          anyMoved = true;
        }
      }
      if (moved === 0) break;
    }

    onProgress?.(0.15 + ((level + 1) / 4) * 0.55);
    if (!anyMoved) break;

    const remap = new Int32Array(curN).fill(-1);
    let nextC = 0;
    for (let i = 0; i < curN; i++) {
      const c = cOf[i];
      if (remap[c] === -1) remap[c] = nextC++;
      cOf[i] = remap[c];
    }
    // Save an actual child partition before coarsening. The last partition
    // itself would give every group just one child, identical to the parent.
    if (level > 0 && nextC < curN && !fineSubSnapshot) {
      fineSubSnapshot = nodeToCur.slice();
      fineSubCount = curN;
    }
    for (let i = 0; i < nodeCount; i++) {
      nodeToCur[i] = cOf[nodeToCur[i]];
    }
    if (nextC >= curN) break;

    // Zero-GC flat CSR coarsening into super-nodes for next Louvain level
    // (eliminates allocating tens of thousands of JS Map instances on 100k+ graphs).
    const nextK = new Float64Array(nextC);
    const rawCounts = new Uint32Array(nextC);
    let totalInter = 0;
    for (let i = 0; i < curN; i++) {
      const ci = cOf[i];
      nextK[ci] += curK[i];
      const s = curStart[i];
      const end = curStart[i + 1];
      let cCount = 0;
      for (let p = s; p < end; p++) {
        if (cOf[curNbr[p]] !== ci) cCount++;
      }
      rawCounts[ci] += cCount;
      totalInter += cCount;
    }

    const rawStart = new Uint32Array(nextC + 1);
    for (let c = 0; c < nextC; c++) rawStart[c + 1] = rawStart[c] + rawCounts[c];
    const rawDst = new Uint32Array(totalInter);
    const rawW = new Float32Array(totalInter);
    const rawCur = rawStart.slice();
    for (let i = 0; i < curN; i++) {
      const ci = cOf[i];
      const s = curStart[i];
      const end = curStart[i + 1];
      let write = rawCur[ci];
      for (let p = s; p < end; p++) {
        const cj = cOf[curNbr[p]];
        if (ci === cj) continue;
        rawDst[write] = cj;
        rawW[write] = curW[p];
        write++;
      }
      rawCur[ci] = write;
    }

    const accW = new Float64Array(nextC);
    const accTouched = new Int32Array(nextC);
    const nextStart = new Uint32Array(nextC + 1);
    // Aggregate each row before writing it. A compacted row can never
    // overtake the next unread row, so no second edge-sized buffer is needed.
    let outPos = 0;
    for (let c = 0; c < nextC; c++) {
      const rs = rawStart[c];
      const re = rawStart[c + 1];
      let tLen = 0;
      for (let p = rs; p < re; p++) {
        const cj = rawDst[p];
        if (accW[cj] === 0) accTouched[tLen++] = cj;
        accW[cj] += rawW[p];
      }
      for (let t = 0; t < tLen; t++) {
        const cj = accTouched[t];
        rawDst[outPos] = cj;
        rawW[outPos] = accW[cj];
        accW[cj] = 0;
        outPos++;
      }
      nextStart[c + 1] = outPos;
    }

    curN = nextC;
    curStart = nextStart;
    curNbr = rawDst.subarray(0, outPos);
    curW = rawW.subarray(0, outPos);
    curK = nextK;
  }

  onProgress?.(0.9);

  // Rank communities by member count descending using flat TypedArrays (zero Map GC).
  const denseCounts = new Int32Array(curN);
  for (let i = 0; i < nodeCount; i++) {
    if (i === rootIndex) continue;
    if (rawDeg[i] === 0 && hasRootEdge[i] === 1) continue;
    denseCounts[nodeToCur[i]]++;
  }

  // Fold tiny shard communities (< 4 non-root members) into their strongest connected real
  // community (size >= 4) whenever real communities exist, preventing 1-3 member clusters
  // while keeping synthetic all-isolated graphs intact.
  const MIN_REAL_CLUSTER_SIZE = 4;
  let hasRealCommunity = false;
  let hasTinyShard = false;
  for (let c = 0; c < curN; c++) {
    if (denseCounts[c] >= MIN_REAL_CLUSTER_SIZE) hasRealCommunity = true;
    else if (denseCounts[c] > 0) hasTinyShard = true;
  }
  const mergeTarget = new Int32Array(curN);
  for (let c = 0; c < curN; c++) mergeTarget[c] = c;

  if (hasRealCommunity && hasTinyShard) {
    const tinyNodes: number[] = [];
    for (let i = 0; i < nodeCount; i++) {
      if (i === rootIndex) continue;
      if (rawDeg[i] === 0 && hasRootEdge[i] === 1) continue;
      const c = nodeToCur[i];
      if (denseCounts[c] > 0 && denseCounts[c] < MIN_REAL_CLUSTER_SIZE) {
        tinyNodes.push(i);
      }
    }
    const targetVotes = new Map<number, Map<number, number>>();
    for (let k = 0; k < tinyNodes.length; k++) {
      const u = tinyNodes[k];
      const cu = nodeToCur[u];
      const s = start[u];
      const end = start[u + 1];
      for (let p = s; p < end; p++) {
        const cv = nodeToCur[nbr[p]];
        if (cv === cu || denseCounts[cv] < MIN_REAL_CLUSTER_SIZE) continue;
        let map = targetVotes.get(cu);
        if (!map) {
          map = new Map<number, number>();
          targetVotes.set(cu, map);
        }
        map.set(cv, (map.get(cv) ?? 0) + wArr[p]);
      }
    }
    // Determine root's strongest real community as fallback for root-only / isolated tiny shards.
    const rootFallbackVotes = new Map<number, number>();
    let bestRealRootC = -1;
    let bestRealRootW = -1;
    for (let e = 0; e < E; e++) {
      const u = edges[e * 2];
      const v = edges[e * 2 + 1];
      const other = u === rootIndex ? v : v === rootIndex ? u : -1;
      if (other < 0 || other >= nodeCount) continue;
      if (rawDeg[other] === 0 && hasRootEdge[other] === 1) continue;
      const c = nodeToCur[other];
      if (denseCounts[c] < MIN_REAL_CLUSTER_SIZE) continue;
      const w = (edgeFlags[e] & 1) ? 2.5 : 1.0;
      const next = (rootFallbackVotes.get(c) ?? 0) + w;
      rootFallbackVotes.set(c, next);
      if (next > bestRealRootW || (next === bestRealRootW && denseCounts[c] > denseCounts[bestRealRootC])) {
        bestRealRootW = next;
        bestRealRootC = c;
      }
    }
    if (bestRealRootC === -1) {
      for (let c = 0; c < curN; c++) {
        if (denseCounts[c] >= MIN_REAL_CLUSTER_SIZE && (bestRealRootC === -1 || denseCounts[c] > denseCounts[bestRealRootC])) {
          bestRealRootC = c;
        }
      }
    }
    for (let c = 0; c < curN; c++) {
      if (denseCounts[c] <= 0 || denseCounts[c] >= MIN_REAL_CLUSTER_SIZE) continue;
      const votes = targetVotes.get(c);
      let bestTarget = bestRealRootC;
      if (votes && votes.size > 0) {
        let bestW = -1;
        for (const [cand, w] of votes) {
          if (w > bestW || (w === bestW && denseCounts[cand] > denseCounts[bestTarget])) {
            bestW = w;
            bestTarget = cand;
          }
        }
      }
      if (bestTarget >= 0 && bestTarget !== c) {
        mergeTarget[c] = bestTarget;
        denseCounts[bestTarget] += denseCounts[c];
        denseCounts[c] = 0;
      }
    }
  }

  const ranked: number[] = [];
  for (let c = 0; c < curN; c++) {
    if (denseCounts[c] > 0) ranked.push(c);
  }
  ranked.sort((a, b) => denseCounts[b] - denseCounts[a] || a - b);
  const finalRemap = new Int32Array(curN);
  for (let idx = 0; idx < ranked.length; idx++) {
    finalRemap[ranked[idx]] = idx;
  }

  const MAX_CLUSTER_SLOTS = 65_535;
  const clusterCount = Math.max(1, Math.min(ranked.length, MAX_CLUSTER_SLOTS));
  const tailBucket = MAX_CLUSTER_SLOTS - 1;
  const clusterSizes = new Uint32Array(clusterCount);
  for (let i = 0; i < nodeCount; i++) {
    if (i === rootIndex) continue;
    if (rawDeg[i] === 0 && hasRootEdge[i] === 1) continue;
    const rawC = finalRemap[mergeTarget[nodeToCur[i]]];
    const finalC = rawC < MAX_CLUSTER_SLOTS ? rawC : tailBucket;
    clusterIds[i] = finalC;
    clusterSizes[finalC]++;
  }

  // Place root (and any root-only leaf neighbors) in the cluster with the most weighted direct
  // neighbor votes, while preserving root's full community breakdown for visualization.
  const rootBreakdown = computeRootClusterShares(
    edges,
    edgeFlags,
    rootIndex,
    clusterIds,
    nodeCount,
    rawDeg
  );
  const bestRootC = rootBreakdown.primaryCluster < clusterCount ? rootBreakdown.primaryCluster : 0;
  if (rootIndex >= 0 && rootIndex < nodeCount) {
    clusterIds[rootIndex] = bestRootC;
    clusterSizes[bestRootC]++;
  }
  for (let i = 0; i < nodeCount; i++) {
    if (i === rootIndex) continue;
    if (rawDeg[i] === 0 && hasRootEdge[i] === 1) {
      clusterIds[i] = bestRootC;
      clusterSizes[bestRootC]++;
    }
  }

  const rawSubSource = fineSubSnapshot ?? nodeToCur;
  const rawSubCap = fineSubSnapshot ? fineSubCount : curN;
  const subRemap = new Int32Array(rawSubCap).fill(-1);
  const subClusterIds = new Uint32Array(nodeCount);
  let subClusterCount = 0;
  for (let i = 0; i < nodeCount; i++) {
    const rawS = rawSubSource[i];
    if (rawS >= 0 && rawS < rawSubCap) {
      let mapped = subRemap[rawS];
      if (mapped === -1) {
        mapped = subClusterCount++;
        subRemap[rawS] = mapped;
      }
      subClusterIds[i] = mapped;
    }
  }
  if (rootIndex >= 0 && rootIndex < nodeCount) {
    // Keep root in its primary cluster's strongest weighted neighbor sub-cluster
    const rootC = clusterIds[rootIndex];
    const subVotes = new Map<number, number>();
    let bestSub = -1;
    let bestVote = -1;
    for (let e = 0; e < E; e++) {
      const u = edges[e * 2];
      const v = edges[e * 2 + 1];
      const other = u === rootIndex ? v : v === rootIndex ? u : -1;
      if (other >= 0 && other < nodeCount && clusterIds[other] === rootC) {
        const sc = subClusterIds[other];
        const w = (edgeFlags[e] & 1) ? 2.5 : 1.0;
        const next = (subVotes.get(sc) ?? 0) + w;
        subVotes.set(sc, next);
        if (next > bestVote || (next === bestVote && sc < bestSub)) {
          bestVote = next;
          bestSub = sc;
        }
      }
    }
    if (bestSub >= 0) {
      subClusterIds[rootIndex] = bestSub;
    }
  }
  subClusterCount = Math.max(1, subClusterCount);

  onProgress?.(1);
  return {
    clusterIds,
    clusterCount,
    clusterSizes,
    subClusterIds,
    subClusterCount,
    rootClusterIds: rootBreakdown.rootClusterIds,
    rootClusterShares: rootBreakdown.rootClusterShares,
  };
}
