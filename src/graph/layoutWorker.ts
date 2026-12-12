/// <reference lib="webworker" />

// Nebulae runs community detection on the full visible topology, then settles
// a sparse set of springs with Barnes-Hut or grid repulsion off the UI thread.

import type { GraphTopology } from "../worker/compactGraph";
import { computeCommunityBridges, extractBridgeMembers, type CommunityBridge } from "./bridges";
import { detectCommunities } from "./community";
import { GridRepulsionSolver } from "./gridRepulsion";

export type LayoutWorkerIn =
  | {
      type: "start";
      runId: number;
      nodeCount: number;
      rootIndex: number;
      is3D: boolean;
      distances: Uint8Array;
      followerCounts: Uint32Array;
      topology: GraphTopology;
      edges: Uint32Array;
      edgeFlags: Uint8Array;
    }
  | {
      type: "patch";
      runId: number;
      nodeCount: number;
      rootIndex: number;
      is3D: boolean;
      distances: Uint8Array;
      followerCounts: Uint32Array;
      topology: GraphTopology;
      edges: Uint32Array;
      edgeFlags: Uint8Array;
      seedPositions: Float32Array;
      clusterIds: Uint16Array;
      clusterCount: number;
      clusterSizes: Uint32Array;
      subClusterIds: Uint32Array;
      pinnedMask: Uint8Array;
      hasChanges: boolean;
    }
  | { type: "setMode"; is3D: boolean }
  | { type: "setPaused"; paused: boolean }
  | { type: "reheat" }
  | { type: "getBridgeMembers"; requestId: number; a: number; b: number; limit?: number }
  | { type: "stop" };

export type LayoutWorkerOut =
  | {
      type: "progress";
      runId: number;
      stage: string;
      progress: number;
    }
  | {
      type: "clusters";
      runId: number;
      clusterIds: Uint16Array;
      clusterCount: number;
      clusterSizes: Uint32Array;
      rootClusterIds: Uint16Array;
      rootClusterShares: Float32Array;
      subClusterIds: Uint32Array;
      bridges: CommunityBridge[];
    }
  | {
      type: "bridges";
      runId: number;
      bridges: CommunityBridge[];
    }
  | {
      type: "bridgeMembers";
      runId: number;
      requestId: number;
      a: number;
      b: number;
      members: Uint32Array;
      masks: Uint8Array;
      totalAll: number;
      totalMutual: number;
      totalAToB: number;
      totalBToA: number;
      pairs: number;
      mutual: number;
      aToB: number;
      bToA: number;
    }
  | {
      type: "positions";
      runId: number;
      positions: Float32Array;
      alpha: number;
      settled: boolean;
      settleMs?: number;
    };

let runId = 0;
let N = 0;
let rootIdx = 0;
let is3D = false;
let paused = false;
let alpha = 0;
let layoutScale = 1;

let posX = new Float32Array(0);
let posY = new Float32Array(0);
let posZ = new Float32Array(0);
let velX = new Float32Array(0);
let velY = new Float32Array(0);
let velZ = new Float32Array(0);
let repX = new Float32Array(0);
let repY = new Float32Array(0);
let repZ = new Float32Array(0);
let tickCount = 0;
let gridPhase = 0;
let nodeWeight = new Float32Array(0);
let nodeDegree = new Uint32Array(0);
let nodeInvDegPow = new Float32Array(0);
let springStrength = new Float32Array(0);
let springResponse = new Float32Array(0);
let clusterIds: Uint16Array = new Uint16Array(0);
let clusterCount = 0;
let subClusterIds: Uint32Array = new Uint32Array(0);
let subClusterCount = 0;
let majorClusterCount = 0;
let subCentroidCap = 0;
let subSumX = new Float64Array(0);
let subSumY = new Float64Array(0);
let subSumZ = new Float64Array(0);
let subCnt = new Uint32Array(0);
let subActiveMask = new Uint8Array(0);
let rootClusterId = 0;
let clusterToSlot = new Int32Array(0);
let lastClusterSizes: Uint32Array = new Uint32Array(0);
let lastDistances: Uint8Array = new Uint8Array(0);
let lastFollowerCounts: Uint32Array = new Uint32Array(0);
let topology: GraphTopology;
let edges: Uint32Array = new Uint32Array(0);
let edgeFlags: Uint8Array = new Uint8Array(0);
let pinnedMask: Uint8Array | null = null;

// Dynamic per-tick cluster centroid buffers (slot 0 is root's primary community)
const MAX_SECTOR_CLUSTERS = 256;
let cBufCap = 0;
let cSumX = new Float64Array(0);
let cSumY = new Float64Array(0);
let cSumZ = new Float64Array(0);
let cCnt = new Uint32Array(0);
let cPushX = new Float64Array(0);
let cPushY = new Float64Array(0);
let cPushZ = new Float64Array(0);
let slotRadius = new Float32Array(0);
let slotMass = new Float64Array(0);
let slotOffsets = new Uint32Array(0);
let slotMembers = new Uint32Array(0);

function ensureClusterBuffers(capacity: number): void {
  if (capacity <= cBufCap) return;
  cBufCap = capacity;
  cSumX = new Float64Array(capacity);
  cSumY = new Float64Array(capacity);
  cSumZ = new Float64Array(capacity);
  cCnt = new Uint32Array(capacity);
  cPushX = new Float64Array(capacity);
  cPushY = new Float64Array(capacity);
  cPushZ = new Float64Array(capacity);
  slotRadius = new Float32Array(capacity);
  slotMass = new Float64Array(capacity);
}

function ensureSubCentroidBuffers(capacity: number): void {
  if (capacity <= subCentroidCap) return;
  subCentroidCap = capacity;
  subSumX = new Float64Array(capacity);
  subSumY = new Float64Array(capacity);
  subSumZ = new Float64Array(capacity);
  subCnt = new Uint32Array(capacity);
  subActiveMask = new Uint8Array(capacity);
}

function rebuildSlotMembership(): void {
  const M = majorClusterCount;
  if (M <= 0 || N <= 0) {
    slotOffsets = new Uint32Array(1);
    slotMembers = new Uint32Array(0);
    return;
  }
  const counts = new Uint32Array(M);
  const slotLen = clusterToSlot.length;
  let totalAssigned = 0;
  for (let s = 0; s < M; s++) slotMass[s] = 0;
  for (let i = 0; i < N; i++) {
    const c = clusterIds[i];
    if (c < slotLen) {
      const s = clusterToSlot[c];
      if (s >= 0 && s < M) {
        counts[s]++;
        slotMass[s] += nodeWeight[i];
        totalAssigned++;
      }
    }
  }
  slotOffsets = new Uint32Array(M + 1);
  let acc = 0;
  for (let s = 0; s < M; s++) {
    slotOffsets[s] = acc;
    acc += counts[s];
  }
  slotOffsets[M] = totalAssigned;
  slotMembers = new Uint32Array(totalAssigned);
  const cursor = slotOffsets.slice(0, M);
  for (let i = 0; i < N; i++) {
    const c = clusterIds[i];
    if (c < slotLen) {
      const s = clusterToSlot[c];
      if (s >= 0 && s < M) {
        slotMembers[cursor[s]++] = i;
      }
    }
  }
}

function hashUnit(seed: number): number {
  let h = Math.imul(seed ^ 0x9e3779b1, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (((h ^ (h >>> 16)) >>> 0) + 0.5) / 4294967296;
}

function buildClusterSlots(sizes: Uint32Array): { slotOrder: number[] } {
  rootClusterId = rootIdx >= 0 && rootIdx < clusterIds.length ? clusterIds[rootIdx] : 0;
  const totalSlots = Math.max(clusterCount, rootClusterId + 1);
  clusterToSlot = new Int32Array(totalSlots).fill(-1);

  const otherCandidates: number[] = [];
  for (let c = 0; c < clusterCount; c++) {
    if (c === rootClusterId) continue;
    if ((sizes[c] ?? 0) >= 5) otherCandidates.push(c);
  }
  otherCandidates.sort((a, b) => (sizes[b] ?? 0) - (sizes[a] ?? 0) || a - b);

  const slotOrder: number[] = [];
  if (clusterCount > 0) {
    slotOrder.push(rootClusterId);
    for (let i = 0; i < otherCandidates.length && slotOrder.length < MAX_SECTOR_CLUSTERS; i++) {
      slotOrder.push(otherCandidates[i]);
    }
  }

  majorClusterCount = slotOrder.length;
  ensureClusterBuffers(Math.max(1, majorClusterCount));
  for (let s = 0; s < majorClusterCount; s++) {
    clusterToSlot[slotOrder[s]] = s;
  }

  const maxSpread = 173 * Math.pow(layoutScale, 0.54);
  for (let s = 0; s < majorClusterCount; s++) {
    const c = slotOrder[s];
    const cSize = Math.max(1, sizes[c] ?? 1);
    slotRadius[s] = Math.min(maxSpread, 24 + Math.sqrt(cSize) * 3.7);
  }

  return { slotOrder };
}

/**
 * Coarse-to-fine organic community network layout (LinLog-inspired force-directed solver on the
 * real inter-cluster affinity backbone). Replaces artificial sphere/disk placement so strongly
 * connected communities organically form continents, bridges, and distinct archipelagos in 2D/3D.
 */
function solveOrganicClusterLayout(
  slotOrder: number[],
  sizes: Uint32Array
): { sectorX: Float32Array; sectorY: Float32Array; sectorZ: Float32Array } {
  const M = slotOrder.length;
  const sectorX = new Float32Array(Math.max(1, M));
  const sectorY = new Float32Array(Math.max(1, M));
  const sectorZ = new Float32Array(Math.max(1, M));
  if (M <= 1) return { sectorX, sectorY, sectorZ };

  const { edges, edgeFlags } = topology;
  const slotLen = clusterToSlot.length;
  const pairW = new Float64Array(M * M);
  const crossK = new Float64Array(M);
  const edgeCount = edges.length >>> 1;
  for (let e = 0; e < edgeCount; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    if (u >= N || v >= N || u === v) continue;
    const cu = clusterIds[u];
    const cv = clusterIds[v];
    if (cu === cv || cu >= slotLen || cv >= slotLen) continue;
    const su = clusterToSlot[cu];
    const sv = clusterToSlot[cv];
    if (su < 0 || sv < 0 || su === sv) continue;
    const a = su < sv ? su : sv;
    const b = su < sv ? sv : su;
    const isRootEdge = u === rootIdx || v === rootIdx;
    const baseW = (edgeFlags[e] & 1) ? 2.5 : 1.0;
    const w = isRootEdge ? baseW * 0.35 : baseW;
    const key = a * M + b;
    pairW[key] += w;
    crossK[a] += w;
    crossK[b] += w;
  }

  // Extract strong normalized-affinity backbone (top-K affinities per cluster) so dense weak noise
  // edges don't pull unrelated continents into a uniform ball.
  const adj: Array<Array<{ to: number; aff: number }>> = Array.from({ length: M }, () => []);
  for (let key = 0; key < pairW.length; key++) {
    const w = pairW[key];
    if (!w) continue;
    const a = Math.floor(key / M);
    const b = key % M;
    const aff = w / Math.sqrt(Math.max(1, crossK[a] * crossK[b]));
    adj[a].push({ to: b, aff });
    adj[b].push({ to: a, aff });
  }

  const backboneMap = new Map<number, number>();
  const maxNeighborsPerCluster = M <= 32 ? 3 : 4;
  let maxAff = 0;
  for (let s = 0; s < M; s++) {
    const list = adj[s];
    if (list.length === 0) continue;
    list.sort((x, y) => y.aff - x.aff || x.to - y.to);
    const topAff = list[0].aff;
    for (let k = 0; k < list.length && k < maxNeighborsPerCluster + 2; k++) {
      if (k >= maxNeighborsPerCluster && list[k].aff < topAff * 0.62) break;
      const other = list[k].to;
      const a = s < other ? s : other;
      const b = s < other ? other : s;
      const key = a * M + b;
      const prev = backboneMap.get(key) ?? 0;
      if (list[k].aff > prev) backboneMap.set(key, list[k].aff);
      if (list[k].aff > maxAff) maxAff = list[k].aff;
    }
  }

  const bU = new Int32Array(backboneMap.size);
  const bV = new Int32Array(backboneMap.size);
  const bNormAff = new Float32Array(backboneMap.size);
  const bAdj: Array<Array<{ to: number; normAff: number }>> = Array.from({ length: M }, () => []);
  let bi = 0;
  const invMaxAff = maxAff > 0 ? 1 / maxAff : 1;
  for (const [key, aff] of backboneMap) {
    const a = Math.floor(key / M);
    const b = key % M;
    const norm = Math.max(0.15, Math.min(1.0, aff * invMaxAff));
    bU[bi] = a;
    bV[bi] = b;
    bNormAff[bi] = norm;
    bAdj[a].push({ to: b, normAff: norm });
    bAdj[b].push({ to: a, normAff: norm });
    bi++;
  }

  // Deterministic affinity-BFS tree seed (breaks circular/spherical symmetry cleanly)
  const visited = new Uint8Array(M);
  const sx = new Float64Array(M);
  const sy = new Float64Array(M);
  const sz = new Float64Array(M);
  const vx = new Float64Array(M);
  const vy = new Float64Array(M);
  const vz = new Float64Array(M);
  const mass = new Float64Array(M);
  let sumSqrtMass = 0;
  let sumRadius = 0;
  for (let s = 0; s < M; s++) {
    const sm = Math.sqrt(Math.max(6, sizes[slotOrder[s]] ?? 6));
    mass[s] = sm;
    sumSqrtMass += sm;
    sumRadius += slotRadius[s];
  }
  const meanSqrtMass = sumSqrtMass > 0 ? sumSqrtMass / M : 1;
  const avgRadius = sumRadius > 0 ? sumRadius / M : 60;
  for (let s = 0; s < M; s++) {
    mass[s] /= meanSqrtMass;
  }

  const queue = new Int32Array(M);
  let componentIdx = 0;
  for (let startS = 0; startS < M; startS++) {
    if (visited[startS]) continue;
    let head = 0;
    let tail = 0;
    visited[startS] = 1;
    queue[tail++] = startS;
    if (componentIdx > 0) {
      const ang = hashUnit(startS * 31 + 7) * Math.PI * 2;
      const dist = (260 + componentIdx * 90) * layoutScale;
      sx[startS] = Math.cos(ang) * dist;
      sy[startS] = Math.sin(ang) * dist;
      sz[startS] = is3D ? (hashUnit(startS * 53 + 11) * 2 - 1) * dist * 0.7 : 0;
    }
    componentIdx++;

    while (head < tail) {
      const cur = queue[head++];
      const nbs = bAdj[cur];
      nbs.sort((x, y) => y.normAff - x.normAff || x.to - y.to);
      for (let k = 0; k < nbs.length; k++) {
        const nxt = nbs[k].to;
        if (visited[nxt]) continue;
        visited[nxt] = 1;
        const step = (slotRadius[cur] + slotRadius[nxt]) * 1.45;
        const theta = hashUnit(nxt * 97 + cur * 13 + 3) * Math.PI * 2;
        if (is3D) {
          const zDir = hashUnit(nxt * 193 + cur * 29 + 5) * 2 - 1;
          const xyR = Math.sqrt(Math.max(0, 1 - zDir * zDir));
          sx[nxt] = sx[cur] + Math.cos(theta) * xyR * step;
          sy[nxt] = sy[cur] + Math.sin(theta) * xyR * step;
          sz[nxt] = sz[cur] + zDir * step;
        } else {
          sx[nxt] = sx[cur] + Math.cos(theta) * step;
          sy[nxt] = sy[cur] + Math.sin(theta) * step;
          sz[nxt] = 0;
        }
        queue[tail++] = nxt;
      }
    }
  }

  // Run LinLog-style force-directed layout on the M super-nodes:
  // ~1/dist far repulsion + affinity-weighted backbone springs + soft non-overlap + light centering
  const ticks = 220;
  const repScale = (is3D ? 0.52 : 0.42) * avgRadius * avgRadius;
  const attractBase = is3D ? 0.068 : 0.062;
  const minTouchMult = 1.28;
  const gravityK = 0.0042;
  const damping = 0.80;

  for (let tick = 0; tick < ticks; tick++) {
    const temp = 1 - tick / ticks;
    const stepAlpha = 0.08 + 0.92 * temp * temp;
    const maxV = (45 + 140 * temp) * layoutScale;

    // 1. All-pairs LinLog repulsion + soft non-overlap
    for (let a = 0; a < M; a++) {
      const ax = sx[a];
      const ay = sy[a];
      const az = sz[a];
      const ma = mass[a];
      const ra = slotRadius[a];
      for (let b = a + 1; b < M; b++) {
        let dx = ax - sx[b];
        let dy = ay - sy[b];
        let dz = is3D ? az - sz[b] : 0;
        let distSq = dx * dx + dy * dy + dz * dz;
        if (distSq < 1e-4) {
          dx = (hashUnit(a * 71 + b * 17 + tick) - 0.5) * 4;
          dy = (hashUnit(a * 37 + b * 59 + tick) - 0.5) * 4;
          dz = is3D ? (hashUnit(a * 11 + b * 83 + tick) - 0.5) * 4 : 0;
          distSq = dx * dx + dy * dy + dz * dz + 1;
        }
        const dist = Math.sqrt(distSq);
        const minTouch = (ra + slotRadius[b]) * minTouchMult;
        // Soft inverse-distance (LinLog) repulsion preserves continent/valley separation
        let f = (repScale * Math.sqrt(ma * mass[b])) / (distSq + minTouch * minTouch * 0.35);
        if (dist < minTouch) {
          f += ((minTouch - dist) / dist) * 0.42;
        }
        const fx = dx * f * stepAlpha;
        const fy = dy * f * stepAlpha;
        const fz = dz * f * stepAlpha;
        vx[a] += fx;
        vy[a] += fy;
        vx[b] -= fx;
        vy[b] -= fy;
        if (is3D) {
          vz[a] += fz;
          vz[b] -= fz;
        }
      }
    }

    // 2. Strong affinity backbone springs
    for (let e = 0; e < bi; e++) {
      const a = bU[e];
      const b = bV[e];
      const norm = bNormAff[e];
      const dx = sx[b] - sx[a];
      const dy = sy[b] - sy[a];
      const dz = is3D ? sz[b] - sz[a] : 0;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz + 1);
      const rest = (slotRadius[a] + slotRadius[b]) * (1.08 + 1.15 * (1 - norm));
      const k = attractBase * Math.pow(norm, 1.35) * stepAlpha;
      const pull = ((dist - rest) / dist) * k;
      const fx = dx * pull;
      const fy = dy * pull;
      const fz = dz * pull;
      vx[a] += fx;
      vy[a] += fy;
      vx[b] -= fx;
      vy[b] -= fy;
      if (is3D) {
        vz[a] += fz;
        vz[b] -= fz;
      }
    }

    // 3. Minimal centering gravity + integrate
    for (let s = 0; s < M; s++) {
      let nvx = (vx[s] - sx[s] * gravityK * stepAlpha) * damping;
      let nvy = (vy[s] - sy[s] * gravityK * stepAlpha) * damping;
      let nvz = is3D ? (vz[s] - sz[s] * gravityK * stepAlpha) * damping : 0;
      const spSq = nvx * nvx + nvy * nvy + nvz * nvz;
      if (spSq > maxV * maxV) {
        const sc = maxV / Math.sqrt(spSq);
        nvx *= sc;
        nvy *= sc;
        nvz *= sc;
      }
      vx[s] = nvx;
      vy[s] = nvy;
      vz[s] = nvz;
      sx[s] += nvx;
      sy[s] += nvy;
      sz[s] = is3D ? sz[s] + nvz : 0;
    }
  }

  // Center the organic network's mass at (0, 0, 0) and isotropically fit to the natural viewport
  // world radius without distorting its organic continent/archipelago silhouette.
  let totalM = 0;
  let meanX = 0;
  let meanY = 0;
  let meanZ = 0;
  for (let s = 0; s < M; s++) {
    const w = Math.max(1, sizes[slotOrder[s]] ?? 1);
    meanX += sx[s] * w;
    meanY += sy[s] * w;
    meanZ += sz[s] * w;
    totalM += w;
  }
  if (totalM > 0) {
    meanX /= totalM;
    meanY /= totalM;
    meanZ /= totalM;
  }
  const extents = new Float64Array(M);
  let maxExtent = 1;
  for (let s = 0; s < M; s++) {
    const cx = sx[s] - meanX;
    const cy = sy[s] - meanY;
    const cz = is3D ? sz[s] - meanZ : 0;
    const ext = Math.hypot(cx, cy, cz) + slotRadius[s];
    extents[s] = ext;
    if (ext > maxExtent) maxExtent = ext;
  }
  const sortedExt = Array.from(extents).sort((a, b) => a - b);
  const p95Ext = sortedExt[Math.min(M - 1, Math.floor(M * 0.95))] || maxExtent;
  const refExtent = Math.min(maxExtent, p95Ext * 1.18);
  const targetExtent = (is3D ? 306 : 330) * layoutScale;
  let fitScale = 1;
  if (refExtent > targetExtent) {
    fitScale = Math.max(0.35, targetExtent / refExtent);
  } else if (refExtent < targetExtent * 0.62 && refExtent > 1) {
    fitScale = Math.min(1.45, (targetExtent * 0.72) / refExtent);
  }
  if (fitScale < 0.95) {
    const rScale = Math.max(0.68, Math.sqrt(fitScale));
    for (let s = 0; s < M; s++) {
      slotRadius[s] = Math.max(18, slotRadius[s] * rScale);
    }
  }
  for (let s = 0; s < M; s++) {
    sectorX[s] = (sx[s] - meanX) * fitScale;
    sectorY[s] = (sy[s] - meanY) * fitScale;
    sectorZ[s] = is3D ? (sz[s] - meanZ) * fitScale : 0;
  }

  return { sectorX, sectorY, sectorZ };
}

// Reusable O(N) Cloud-in-Cell Particle-Mesh solver for large graphs (N > 8,000):
// bilinear (2D) / trilinear (3D) deposition & interpolation with deterministic grid-phase shifts
// eliminates grid-seam pileups while staying ~80x faster than a Barnes-Hut Octree.
const gridRepulsionSolver = new GridRepulsionSolver();

// Flat Octree pool (reused every tick for N <= 8,000 -> zero GC allocations).
let maxTreeNodes = 0;
let tCX = new Float32Array(0);
let tCY = new Float32Array(0);
let tCZ = new Float32Array(0);
let tHalf = new Float32Array(0);
let tMass = new Float32Array(0);
let tCOMX = new Float32Array(0);
let tCOMY = new Float32Array(0);
let tCOMZ = new Float32Array(0);
let tBody = new Int32Array(0); // >=0 leaf body index, -1 empty, -2 internal
let tChild = new Int32Array(0); // 8 children per tree node
let tCount = 0;

let timerId: ReturnType<typeof setTimeout> | null = null;
let lastEmitMs = 0;

function ensureTreePool(capacity: number): void {
  if (capacity <= maxTreeNodes) return;
  maxTreeNodes = capacity;
  tCX = new Float32Array(capacity);
  tCY = new Float32Array(capacity);
  tCZ = new Float32Array(capacity);
  tHalf = new Float32Array(capacity);
  tMass = new Float32Array(capacity);
  tCOMX = new Float32Array(capacity);
  tCOMY = new Float32Array(capacity);
  tCOMZ = new Float32Array(capacity);
  tBody = new Int32Array(capacity);
  tChild = new Int32Array(capacity * 8);
}

function allocTreeNode(cx: number, cy: number, cz: number, half: number): number {
  if (tCount >= maxTreeNodes) return -1;
  const idx = tCount++;
  tCX[idx] = cx;
  tCY[idx] = cy;
  tCZ[idx] = cz;
  tHalf[idx] = half;
  tMass[idx] = 0;
  tCOMX[idx] = 0;
  tCOMY[idx] = 0;
  tCOMZ[idx] = 0;
  tBody[idx] = -1;
  const base = idx * 8;
  tChild[base] = -1;
  tChild[base + 1] = -1;
  tChild[base + 2] = -1;
  tChild[base + 3] = -1;
  tChild[base + 4] = -1;
  tChild[base + 5] = -1;
  tChild[base + 6] = -1;
  tChild[base + 7] = -1;
  return idx;
}

function octantOf(nodeIdx: number, x: number, y: number, z: number): number {
  let oct = 0;
  if (x >= tCX[nodeIdx]) oct |= 1;
  if (y >= tCY[nodeIdx]) oct |= 2;
  if (is3D && z >= tCZ[nodeIdx]) oct |= 4;
  return oct;
}

function insertBody(rootNode: number, body: number): void {
  const bx = posX[body];
  const by = posY[body];
  const bz = is3D ? posZ[body] : 0;
  const bw = nodeWeight[body];

  let cur = rootNode;
  let depth = 0;
  while (depth < 20) {
    const existing = tBody[cur];
    if (existing === -1) {
      tBody[cur] = body;
      tMass[cur] = bw;
      tCOMX[cur] = bx;
      tCOMY[cur] = by;
      tCOMZ[cur] = bz;
      return;
    }

    if (existing >= 0) {
      tBody[cur] = -2;
      const oldBody = existing;
      const ox = posX[oldBody];
      const oy = posY[oldBody];
      const oz = is3D ? posZ[oldBody] : 0;
      const half = tHalf[cur] * 0.5;
      if (half < 1e-3) {
        const newM = tMass[cur] + bw;
        tCOMX[cur] = (tCOMX[cur] * tMass[cur] + bx * bw) / newM;
        tCOMY[cur] = (tCOMY[cur] * tMass[cur] + by * bw) / newM;
        tCOMZ[cur] = (tCOMZ[cur] * tMass[cur] + bz * bw) / newM;
        tMass[cur] = newM;
        return;
      }

      const oldOct = octantOf(cur, ox, oy, oz);
      const oldChild = allocTreeNode(
        tCX[cur] + (oldOct & 1 ? half : -half),
        tCY[cur] + (oldOct & 2 ? half : -half),
        is3D ? tCZ[cur] + (oldOct & 4 ? half : -half) : 0,
        half
      );
      if (oldChild === -1) return;
      tChild[cur * 8 + oldOct] = oldChild;
      tBody[oldChild] = oldBody;
      const ow = nodeWeight[oldBody];
      tMass[oldChild] = ow;
      tCOMX[oldChild] = ox;
      tCOMY[oldChild] = oy;
      tCOMZ[oldChild] = oz;
    }

    const prevM = tMass[cur];
    const nextM = prevM + bw;
    tCOMX[cur] = (tCOMX[cur] * prevM + bx * bw) / nextM;
    tCOMY[cur] = (tCOMY[cur] * prevM + by * bw) / nextM;
    tCOMZ[cur] = (tCOMZ[cur] * prevM + bz * bw) / nextM;
    tMass[cur] = nextM;

    const oct = octantOf(cur, bx, by, bz);
    const slot = cur * 8 + oct;
    let next = tChild[slot];
    if (next === -1) {
      const half = tHalf[cur] * 0.5;
      next = allocTreeNode(
        tCX[cur] + (oct & 1 ? half : -half),
        tCY[cur] + (oct & 2 ? half : -half),
        is3D ? tCZ[cur] + (oct & 4 ? half : -half) : 0,
        half
      );
      if (next === -1) return;
      tChild[slot] = next;
    }
    cur = next;
    depth++;
  }
}

const stack = new Int32Array(256);

function computeBarnesHutRepulsion(thetaSq: number, repulsionStrength: number): void {
  if (N <= 1) return;
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;

  for (let i = 0; i < N; i++) {
    const x = posX[i], y = posY[i], z = is3D ? posZ[i] : 0;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = is3D ? (minZ + maxZ) * 0.5 : 0;
  const span = Math.max(maxX - minX, maxY - minY, is3D ? maxZ - minZ : 0, 10);
  const half = span * 0.52;

  ensureTreePool(Math.min(350_000, Math.max(4096, N * 4)));
  tCount = 0;
  const rootTree = allocTreeNode(cx, cy, cz, half);
  for (let i = 0; i < N; i++) {
    insertBody(rootTree, i);
  }

  const childLimit = is3D ? 8 : 4;
  const softening = 18.0;

  for (let i = 0; i < N; i++) {
    if (pinnedMask !== null && pinnedMask[i] === 1) {
      repX[i] = 0;
      repY[i] = 0;
      repZ[i] = 0;
      continue;
    }
    const bx = posX[i];
    const by = posY[i];
    const bz = is3D ? posZ[i] : 0;
    let fx = 0, fy = 0, fz = 0;

    let sp = 0;
    stack[sp++] = rootTree;

    while (sp > 0) {
      const node = stack[--sp];
      const m = tMass[node];
      if (m <= 0) continue;
      const leafBody = tBody[node];
      if (leafBody === i) continue;

      const dx = bx - tCOMX[node];
      const dy = by - tCOMY[node];
      const dz = is3D ? bz - tCOMZ[node] : 0;
      const distSq = dx * dx + dy * dy + dz * dz + softening;
      const size = tHalf[node] * 2;

      if (leafBody >= 0 || size * size < thetaSq * distSq) {
        const invDist = 1 / Math.sqrt(distSq);
        const force = (repulsionStrength * m * invDist) / distSq;
        fx += dx * force;
        fy += dy * force;
        if (is3D) fz += dz * force;
      } else {
        const base = node * 8;
        for (let c = 0; c < childLimit; c++) {
          const ch = tChild[base + c];
          if (ch !== -1 && sp < 255) stack[sp++] = ch;
        }
      }
    }

    repX[i] = fx;
    repY[i] = fy;
    repZ[i] = is3D ? fz : 0;
  }
}

// These weights depend only on the graph. Reuse them across all ticks and camera modes.
function prepareSprings(): void {
  nodeDegree = new Uint32Array(N);
  nodeInvDegPow = new Float32Array(N);
  springStrength = new Float32Array(edgeFlags.length);
  springResponse = new Float32Array(N);
  for (let e = 0; e < edgeFlags.length; e++) {
    const u = edges[e * 2], v = edges[e * 2 + 1];
    nodeDegree[u]++;
    nodeDegree[v]++;
    const mutual = (edgeFlags[e] & 1) !== 0;
    const root = u === rootIdx || v === rootIdx;
    if (clusterIds[u] !== clusterIds[v]) {
      springStrength[e] = mutual ? 0.14 : 0.07;
    } else if (subClusterCount > 1 && subClusterIds[u] === subClusterIds[v]) {
      springStrength[e] = root ? (mutual ? 1.15 : 0.78) : (mutual ? 1.44 : 0.96);
    } else {
      springStrength[e] = mutual ? 0.72 : root ? 0.48 : 0.44;
    }
  }
  for (let i = 0; i < N; i++) {
    const degree = nodeDegree[i];
    nodeInvDegPow[i] = Math.pow(degree + 1, -0.62);
    springResponse[i] = nodeInvDegPow[i] * (degree <= 1 ? 0.22 : degree === 2 ? 0.58 : 1);
  }
}

function initializeClusterPositions(
  distances: Uint8Array,
  followerCounts: Uint32Array,
  clusterSizes: Uint32Array,
): void {
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  layoutScale = Math.max(1, Math.pow(N / 450, 0.36));

  const edgeCount = edges.length >>> 1;
  const { slotOrder } = buildClusterSlots(clusterSizes);
  const sectorCount = Math.max(1, slotOrder.length);
  const { sectorX, sectorY, sectorZ } = solveOrganicClusterLayout(slotOrder, clusterSizes);

  // Measure natural organic bounding radius for any rare untracked tail clusters (>256 or size<5)
  let maxOrganicR = 180 * layoutScale;
  for (let s = 0; s < sectorCount; s++) {
    const r = Math.hypot(sectorX[s], sectorY[s], is3D ? sectorZ[s] : 0) + slotRadius[s];
    if (r > maxOrganicR) maxOrganicR = r;
  }

  // Compute one shared organic satellite anchor per untracked tail cluster (>256 or size<5)
  // using all cross-cluster edges of that cluster, so a tail cluster's bridge hub and followers
  // NEVER split onto opposite sides of the graph into long radial beams.
  const cCount = Math.max(1, clusterCount);
  const tailBridgeX = new Float64Array(cCount);
  const tailBridgeY = new Float64Array(cCount);
  const tailBridgeZ = new Float64Array(cCount);
  const tailBridgeW = new Float64Array(cCount);
  const slotLen = clusterToSlot.length;
  const topoEdges = topology.edges;
  const topoFlags = topology.edgeFlags;
  for (let e = 0; e < topoFlags.length; e++) {
    const u = topoEdges[e * 2];
    const v = topoEdges[e * 2 + 1];
    if (u >= N || v >= N || u === rootIdx || v === rootIdx) continue;
    const cu = clusterIds[u];
    const cv = clusterIds[v];
    if (cu === cv || cu >= cCount || cv >= cCount) continue;
    const su = cu < slotLen ? clusterToSlot[cu] : -1;
    const sv = cv < slotLen ? clusterToSlot[cv] : -1;
    const w = (topoFlags[e] & 1) ? 2.5 : 1.0;
    if (su < 0 && sv >= 0 && sv < sectorCount) {
      tailBridgeX[cu] += sectorX[sv] * w;
      tailBridgeY[cu] += sectorY[sv] * w;
      tailBridgeZ[cu] += sectorZ[sv] * w;
      tailBridgeW[cu] += w;
    } else if (sv < 0 && su >= 0 && su < sectorCount) {
      tailBridgeX[cv] += sectorX[su] * w;
      tailBridgeY[cv] += sectorY[su] * w;
      tailBridgeZ[cv] += sectorZ[su] * w;
      tailBridgeW[cv] += w;
    }
  }

  const tailAnchorX = new Float32Array(cCount);
  const tailAnchorY = new Float32Array(cCount);
  const tailAnchorZ = new Float32Array(cCount);
  const outerBaseR = maxOrganicR * 1.04;
  for (let c = 0; c < cCount; c++) {
    const slot = c < slotLen ? clusterToSlot[c] : -1;
    if (slot >= 0 && slot < sectorCount) continue;
    const cSize = Math.max(1, clusterSizes[c] ?? 1);
    const tailSpread = Math.min(20 + Math.sqrt(cSize) * 3.0, 56);
    const ang = goldenAngle * (c + 1);
    if (tailBridgeW[c] > 0) {
      const invW = 1 / tailBridgeW[c];
      const cx = tailBridgeX[c] * invW;
      const cy = tailBridgeY[c] * invW;
      const cz = is3D ? tailBridgeZ[c] * invW : 0;
      const offsetDist = tailSpread * 1.6 + 42;
      const zOff = is3D ? (hashUnit(c * 131 + 17) * 2 - 1) * offsetDist * 0.7 : 0;
      const xyR = is3D ? Math.sqrt(Math.max(0, offsetDist * offsetDist - zOff * zOff)) : offsetDist;
      tailAnchorX[c] = cx + Math.cos(ang) * xyR;
      tailAnchorY[c] = cy + Math.sin(ang) * xyR;
      tailAnchorZ[c] = cz + zOff;
    } else {
      // Wide, sparse deep-field scatter so disconnected micro-clusters never form a hard outer ring.
      const uR = hashUnit((c + 1) * 2654435761 ^ 0x9e3779b9);
      const uA = hashUnit((c + 1) * 1597334677 ^ 0x517cc1b7);
      const scatterAng = ang + (uA - 0.5) * 0.65;
      const scatterR = outerBaseR * (0.94 + Math.pow(uR, 0.75) * 0.58);
      if (is3D) {
        const zDir = hashUnit((c + 1) * 2246822519 ^ 0x85ebca6b) * 2 - 1;
        const xyR = Math.sqrt(Math.max(0, 1 - zDir * zDir));
        tailAnchorX[c] = Math.cos(scatterAng) * xyR * scatterR;
        tailAnchorY[c] = Math.sin(scatterAng) * xyR * scatterR;
        tailAnchorZ[c] = zDir * scatterR * 0.72;
      } else {
        tailAnchorX[c] = Math.cos(scatterAng) * scatterR;
        tailAnchorY[c] = Math.sin(scatterAng) * scatterR;
        tailAnchorZ[c] = 0;
      }
    }
  }

  initializeOrganicPositions(
    distances, followerCounts, clusterSizes, slotOrder, sectorX, sectorY, sectorZ,
    tailAnchorX, tailAnchorY, tailAnchorZ
  );
}

function initializeOrganicPositions(
  distances: Uint8Array,
  followerCounts: Uint32Array,
  clusterSizes: Uint32Array,
  slotOrder: number[],
  sectorX: Float32Array,
  sectorY: Float32Array,
  sectorZ: Float32Array,
  tailAnchorX: Float32Array,
  tailAnchorY: Float32Array,
  tailAnchorZ: Float32Array
): void {
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const edgeCount = edges.length >>> 1;
  const sectorCount = Math.max(1, slotOrder.length);
  const cCount = Math.max(1, clusterCount);
  const slotLen = clusterToSlot.length;
  const sCount = Math.max(1, subClusterCount);
  const hasSubHierarchy = subClusterIds.length === N && sCount > 1;

  ensureSubCentroidBuffers(sCount);
  subActiveMask.fill(0, 0, sCount);

  const bridgeX = new Float32Array(N);
  const bridgeY = new Float32Array(N);
  const bridgeZ = new Float32Array(N);
  const bridgeW = new Float32Array(N);
  const leafParent = new Int32Array(N).fill(-1);

  const subSize = new Uint32Array(sCount);
  const subParent = new Int32Array(sCount).fill(-1);
  const subTideX = new Float64Array(sCount);
  const subTideY = new Float64Array(sCount);
  const subTideZ = new Float64Array(sCount);
  const subTideW = new Float64Array(sCount);
  const subPairW = new Map<number, number>();

  for (let i = 0; i < N; i++) {
    const d = Math.min(distances[i], 15);
    const followers = followerCounts[i];
    nodeWeight[i] = d === 0 ? 5.5 : 1.0 + Math.log10(followers + 1) * 0.58;
    if (hasSubHierarchy && i !== rootIdx) {
      const sc = subClusterIds[i];
      if (sc < sCount) {
        subSize[sc]++;
        if (subParent[sc] === -1) subParent[sc] = clusterIds[i];
      }
    }
  }

  for (let e = 0; e < edgeCount; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    if (nodeDegree[u] === 1) leafParent[u] = v;
    if (nodeDegree[v] === 1) leafParent[v] = u;
  }

  // Orient the clouds using all visible follow pairs, including links too faint to draw.
  for (let e = 0; e < topology.edgeFlags.length; e++) {
    const u = topology.edges[e * 2];
    const v = topology.edges[e * 2 + 1];
    const w = topology.edgeFlags[e] ? 2.5 : 1;
    if (u === rootIdx || v === rootIdx) continue;

    const cu = clusterIds[u];
    const cv = clusterIds[v];
    if (cu !== cv) {
      const su = cu < slotLen ? clusterToSlot[cu] : -1;
      const sv = cv < slotLen ? clusterToSlot[cv] : -1;
      if (sv >= 0 && sv < sectorCount) {
        bridgeX[u] += sectorX[sv] * w;
        bridgeY[u] += sectorY[sv] * w;
        bridgeZ[u] += sectorZ[sv] * w;
        bridgeW[u] += w;
      }
      if (su >= 0 && su < sectorCount) {
        bridgeX[v] += sectorX[su] * w;
        bridgeY[v] += sectorY[su] * w;
        bridgeZ[v] += sectorZ[su] * w;
        bridgeW[v] += w;
      }
      if (su >= 0 && sv >= 0 && su < sectorCount && sv < sectorCount) {
        if (hasSubHierarchy) {
          const scu = subClusterIds[u];
          const scv = subClusterIds[v];
          if (scu < sCount) {
            subTideX[scu] += (sectorX[sv] - sectorX[su]) * w;
            subTideY[scu] += (sectorY[sv] - sectorY[su]) * w;
            subTideZ[scu] += (sectorZ[sv] - sectorZ[su]) * w;
            subTideW[scu] += w;
          }
          if (scv < sCount) {
            subTideX[scv] += (sectorX[su] - sectorX[sv]) * w;
            subTideY[scv] += (sectorY[su] - sectorY[sv]) * w;
            subTideZ[scv] += (sectorZ[su] - sectorZ[sv]) * w;
            subTideW[scv] += w;
          }
        }
      }
    } else if (hasSubHierarchy) {
      const scu = subClusterIds[u];
      const scv = subClusterIds[v];
      if (scu !== scv && scu < sCount && scv < sCount) {
        const a = scu < scv ? scu : scv;
        const b = scu < scv ? scv : scu;
        const key = a * sCount + b;
        subPairW.set(key, (subPairW.get(key) ?? 0) + w);
      }
    }
  }

  // 1. Solve real 2D/3D sub-cluster topology inside each macro-cluster (fast O(K^2), K <= 28)
  const subOffX = new Float32Array(sCount);
  const subOffY = new Float32Array(sCount);
  const subOffZ = new Float32Array(sCount);
  const subSpread = new Float32Array(sCount);
  const subPlaced = new Uint8Array(sCount);

  const subsByMacro: number[][] = Array.from({ length: cCount }, () => []);
  if (hasSubHierarchy) {
    for (let sc = 0; sc < sCount; sc++) {
      const p = subParent[sc];
      if (p >= 0 && p < cCount && subSize[sc] > 0) {
        subsByMacro[p].push(sc);
      }
    }
  }

  // Track monolithic clusters (dominant single sub-cluster) so we can seed their real top hubs
  const clusterNeedsHubSeeds = new Uint8Array(cCount);
  const MAX_SOLVED_SUBS = 28;

  for (let c = 0; c < cCount; c++) {
    const slot = c < slotLen ? clusterToSlot[c] : -1;
    const hasSlot = slot >= 0 && slot < sectorCount;
    const cSize = Math.max(1, clusterSizes[c] ?? 1);
    const galaxyR = hasSlot ? slotRadius[slot] : Math.min(22 + Math.sqrt(cSize) * 3.0, 56);
    const list = subsByMacro[c];

    if (list.length === 0) {
      if (cSize >= 220) clusterNeedsHubSeeds[c] = 1;
      continue;
    }

    list.sort((a, b) => subSize[b] - subSize[a] || a - b);
    const topShare = subSize[list[0]] / cSize;
    if (cSize >= 220 && (list.length <= 2 || topShare > 0.62)) {
      clusterNeedsHubSeeds[c] = 1;
    }

    const K = Math.min(list.length, MAX_SOLVED_SUBS);
    if (K === 1) {
      const sc = list[0];
      subOffX[sc] = 0;
      subOffY[sc] = 0;
      subOffZ[sc] = 0;
      subSpread[sc] = galaxyR * 0.72;
      subPlaced[sc] = 1;
      continue;
    }

    const lx = new Float64Array(K);
    const ly = new Float64Array(K);
    const lz = new Float64Array(K);
    const lvx = new Float64Array(K);
    const lvy = new Float64Array(K);
    const lvz = new Float64Array(K);
    const lr = new Float64Array(K);

    for (let k = 0; k < K; k++) {
      const sc = list[k];
      const share = subSize[sc] / cSize;
      lr[k] = galaxyR * Math.max(0.13, Math.min(0.54, 0.11 + Math.sqrt(share) * 0.56));
      if (k === 0) {
        lx[k] = 0;
        ly[k] = 0;
        lz[k] = 0;
      } else {
        const frac = k / Math.max(1, K - 1);
        const seedR = galaxyR * (0.28 + 0.44 * Math.sqrt(frac));
        if (subTideW[sc] > 0) {
          const tx = subTideX[sc];
          const ty = subTideY[sc];
          const tz = is3D ? subTideZ[sc] : 0;
          const tLen = Math.hypot(tx, ty, tz) || 1;
          const jAng = (hashUnit(sc * 47 + 11) - 0.5) * 0.75;
          const cosJ = Math.cos(jAng);
          const sinJ = Math.sin(jAng);
          const ux = tx / tLen;
          const uy = ty / tLen;
          lx[k] = (ux * cosJ - uy * sinJ) * seedR;
          ly[k] = (ux * sinJ + uy * cosJ) * seedR;
          lz[k] = is3D ? (tz / tLen + (hashUnit(sc * 83 + 5) - 0.5) * 0.35) * seedR : 0;
        } else if (is3D) {
          const zDir = 1 - ((k + 0.5) / K) * 2;
          const xyR = Math.sqrt(Math.max(0, 1 - zDir * zDir));
          const ang = goldenAngle * k + c * 1.17;
          lx[k] = Math.cos(ang) * xyR * seedR;
          ly[k] = Math.sin(ang) * xyR * seedR;
          lz[k] = zDir * seedR;
        } else {
          const ang = goldenAngle * k + c * 1.17;
          lx[k] = Math.cos(ang) * seedR;
          ly[k] = Math.sin(ang) * seedR;
          lz[k] = 0;
        }
      }
    }

    // Collect intra-cluster sub-cluster edges among these K tracked sub-clusters
    const subEdgeA: number[] = [];
    const subEdgeB: number[] = [];
    const subEdgeW: number[] = [];
    for (let a = 0; a < K; a++) {
      const sca = list[a];
      for (let b = a + 1; b < K; b++) {
        const scb = list[b];
        const key = sca < scb ? sca * sCount + scb : scb * sCount + sca;
        const w = subPairW.get(key);
        if (w && w > 0) {
          const norm = Math.min(1.5, w / Math.sqrt(Math.max(1, subSize[sca] * subSize[scb])) * 4.5);
          subEdgeA.push(a);
          subEdgeB.push(b);
          subEdgeW.push(norm);
        }
      }
    }

    // Run 65 fast mini-LinLog force ticks on the K sub-clusters
    const subTicks = 65;
    const minSepMult = 0.84;
    const maxLocalR = galaxyR * 1.22;
    for (let tick = 0; tick < subTicks; tick++) {
      const temp = 1 - tick / subTicks;
      const stepA = 0.12 + 0.88 * temp * temp;
      for (let a = 0; a < K; a++) {
        for (let b = a + 1; b < K; b++) {
          let dx = lx[a] - lx[b];
          let dy = ly[a] - ly[b];
          let dz = is3D ? lz[a] - lz[b] : 0;
          let d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < 1e-4) {
            dx = (hashUnit(a * 31 + b * 17 + tick) - 0.5) * 2;
            dy = (hashUnit(a * 53 + b * 23 + tick) - 0.5) * 2;
            dz = is3D ? (hashUnit(a * 71 + b * 13 + tick) - 0.5) * 2 : 0;
            d2 = dx * dx + dy * dy + dz * dz + 0.1;
          }
          const d = Math.sqrt(d2);
          const minSep = (lr[a] + lr[b]) * minSepMult;
          let f = (0.14 * lr[a] * lr[b]) / (d2 + minSep * minSep * 0.25);
          if (d < minSep) {
            f += ((minSep - d) / d) * 0.42;
          }
          const fx = dx * f * stepA;
          const fy = dy * f * stepA;
          const fz = dz * f * stepA;
          lvx[a] += fx;
          lvy[a] += fy;
          lvx[b] -= fx;
          lvy[b] -= fy;
          if (is3D) {
            lvz[a] += fz;
            lvz[b] -= fz;
          }
        }
      }
      for (let e = 0; e < subEdgeA.length; e++) {
        const a = subEdgeA[e];
        const b = subEdgeB[e];
        const w = subEdgeW[e];
        const dx = lx[b] - lx[a];
        const dy = ly[b] - ly[a];
        const dz = is3D ? lz[b] - lz[a] : 0;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz + 1);
        const rest = (lr[a] + lr[b]) * 0.78;
        const pull = ((d - rest) / d) * (0.08 + 0.14 * w) * stepA;
        lvx[a] += dx * pull;
        lvy[a] += dy * pull;
        lvx[b] -= dx * pull;
        lvy[b] -= dy * pull;
        if (is3D) {
          lvz[a] += dz * pull;
          lvz[b] -= dz * pull;
        }
      }
      for (let k = 0; k < K; k++) {
        const sc = list[k];
        // Pull bridge sub-communities gently toward the side facing their strongest neighbor galaxy
        if (subTideW[sc] > 0) {
          const tx = subTideX[sc];
          const ty = subTideY[sc];
          const tz = is3D ? subTideZ[sc] : 0;
          const tLen = Math.hypot(tx, ty, tz) || 1;
          const tideFrac = Math.min(1, subTideW[sc] / Math.max(4, subSize[sc] * 0.45));
          const targetR = galaxyR * (0.34 + 0.42 * tideFrac);
          const tidePull = 0.055 * stepA;
          lvx[k] += ((tx / tLen) * targetR - lx[k]) * tidePull;
          lvy[k] += ((ty / tLen) * targetR - ly[k]) * tidePull;
          if (is3D) lvz[k] += ((tz / tLen) * targetR - lz[k]) * tidePull;
        }
        // Soft containment + light centering
        const r = Math.hypot(lx[k], ly[k], is3D ? lz[k] : 0);
        const cPull = r > maxLocalR ? (0.08 * (r - maxLocalR)) / r : 0.012;
        lvx[k] = (lvx[k] - lx[k] * cPull * stepA) * 0.78;
        lvy[k] = (lvy[k] - ly[k] * cPull * stepA) * 0.78;
        lvz[k] = is3D ? (lvz[k] - lz[k] * cPull * stepA) * 0.78 : 0;
        lx[k] += lvx[k];
        ly[k] += lvy[k];
        if (is3D) lz[k] += lvz[k];
      }
    }

    // Mass-center the solved subgroups.
    let mx = 0;
    let my = 0;
    let mz = 0;
    let mTot = 0;
    for (let k = 0; k < K; k++) {
      const m = subSize[list[k]];
      mx += lx[k] * m;
      my += ly[k] * m;
      mz += lz[k] * m;
      mTot += m;
    }
    if (mTot > 0) {
      mx /= mTot;
      my /= mTot;
      mz /= mTot;
    }
    let maxExt = 1;
    for (let k = 0; k < K; k++) {
      lx[k] -= mx;
      ly[k] -= my;
      lz[k] -= mz;
      const ext = Math.hypot(lx[k], ly[k], is3D ? lz[k] : 0) + lr[k] * 0.5;
      if (ext > maxExt) maxExt = ext;
    }
    const maxClampMult = 1.58;
    const clampScale = maxExt > galaxyR * maxClampMult ? (galaxyR * maxClampMult) / maxExt : 1.0;

    for (let k = 0; k < K; k++) {
      const sc = list[k];
      subOffX[sc] = lx[k] * clampScale;
      subOffY[sc] = ly[k] * clampScale;
      subOffZ[sc] = is3D ? lz[k] * clampScale : 0;
      subSpread[sc] = Math.max(12, lr[k] * clampScale * 1.18);
      subPlaced[sc] = 1;
      if (hasSlot && subSize[sc] >= 12) {
        subActiveMask[sc] = 1;
      }
    }
    // Small groups outside the local solver follow their strongest solved neighbor.
    // Avoid a fixed-radius ring when there is no evidence for a direction.
    for (let k = K; k < list.length; k++) {
      const sc = list[k];
      let best = -1;
      let strongest = 0;
      for (let j = 0; j < K; j++) {
        const other = list[j];
        const w = subPairW.get(Math.min(sc, other) * sCount + Math.max(sc, other)) ?? 0;
        if (w > strongest) {
          best = other;
          strongest = w;
        }
      }
      const angle = hashUnit(sc * 71 + 13) * Math.PI * 2;
      const scatter = galaxyR * (best >= 0 ? 0.34 : 0.86) * Math.sqrt(hashUnit(sc * 41 + 9));
      subOffX[sc] = (best < 0 ? 0 : subOffX[best]) + Math.cos(angle) * scatter;
      subOffY[sc] = (best < 0 ? 0 : subOffY[best]) + Math.sin(angle) * scatter;
      subOffZ[sc] = is3D ? (best < 0 ? 0 : subOffZ[best]) + (hashUnit(sc * 67 + 3) * 2 - 1) * scatter : 0;
      subSpread[sc] = Math.max(10, galaxyR * 0.16);
      subPlaced[sc] = 1;
    }
  }

  // Seed the most connected hubs in large communities with little internal structure.
  const MAX_LOCAL_HUBS = 8;
  const hubSeedRank = new Int8Array(N).fill(-1);
  const topHubNodes = new Int32Array(cCount * MAX_LOCAL_HUBS).fill(-1);
  const topHubDegs = new Uint32Array(cCount * MAX_LOCAL_HUBS);
  for (let i = 0; i < N; i++) {
    if (i === rootIdx) continue;
    const c = clusterIds[i];
    if (c >= cCount || clusterNeedsHubSeeds[c] === 0) continue;
    const deg = nodeDegree[i];
    if (deg < 4) continue;
    const base = c * MAX_LOCAL_HUBS;
    if (deg <= topHubDegs[base + MAX_LOCAL_HUBS - 1]) continue;
    let pos = MAX_LOCAL_HUBS - 1;
    while (pos > 0 && deg > topHubDegs[base + pos - 1]) {
      topHubDegs[base + pos] = topHubDegs[base + pos - 1];
      topHubNodes[base + pos] = topHubNodes[base + pos - 1];
      pos--;
    }
    topHubDegs[base + pos] = deg;
    topHubNodes[base + pos] = i;
  }
  for (let c = 0; c < cCount; c++) {
    if (clusterNeedsHubSeeds[c] === 0) continue;
    const base = c * MAX_LOCAL_HUBS;
    for (let h = 0; h < MAX_LOCAL_HUBS; h++) {
      const idx = topHubNodes[base + h];
      if (idx >= 0) hubSeedRank[idx] = h;
    }
  }

  // Seed the stars around their subcommunity centers.
  const anchorX = new Float32Array(N);
  const anchorY = new Float32Array(N);
  const anchorZ = new Float32Array(N);

  for (let i = 0; i < N; i++) {
    const d = Math.min(distances[i], 15);
    if (i === rootIdx || d === 0) {
      const rx = sectorX[0] ?? 0;
      const ry = sectorY[0] ?? 0;
      const rz = is3D ? (sectorZ[0] ?? 0) : 0;
      posX[i] = rx;
      posY[i] = ry;
      posZ[i] = rz;
      anchorX[i] = rx;
      anchorY[i] = ry;
      anchorZ[i] = rz;
      continue;
    }

    const c = clusterIds[i];
    const slot = c < slotLen ? clusterToSlot[c] : -1;
    const hasSlot = slot >= 0 && slot < sectorCount;
    const cSize = Math.max(1, clusterSizes[c] ?? 1);
    const baseX = hasSlot ? sectorX[slot] : tailAnchorX[c];
    const baseY = hasSlot ? sectorY[slot] : tailAnchorY[c];
    const baseZ = hasSlot ? sectorZ[slot] : tailAnchorZ[c];
    const galaxyR = hasSlot ? slotRadius[slot] : Math.min(22 + Math.sqrt(cSize) * 3.0, 56);

    const sc = hasSubHierarchy ? subClusterIds[i] : 0;
    const useSub = hasSubHierarchy && sc < sCount && subPlaced[sc] === 1;
    let cx = baseX + (useSub ? subOffX[sc] : 0);
    let cy = baseY + (useSub ? subOffY[sc] : 0);
    let cz = is3D ? baseZ + (useSub ? subOffZ[sc] : 0) : 0;
    const localR = useSub ? subSpread[sc] : galaxyR * 0.70;

    const uR = hashUnit((i + 1) * 2654435761 ^ (c * 97 + 13));
    const uAng = hashUnit((i + 1) * 1597334677 ^ 0x517cc1b7) * Math.PI * 2;
    const uZ = hashUnit((i + 1) * 2246822519 ^ 0x85ebca6b) * 2 - 1;
    const degLog = Math.log1p(nodeDegree[i]);
    const hubPull = 1 / (1 + degLog * 0.42);

    let px: number;
    let py: number;
    let pz: number;

    const hRank = hubSeedRank[i];
    if (hRank >= 0) {
      // Spread top local hubs organically using real tidal/bridge direction or asymmetric spacing
      const hubR = hRank === 0 ? galaxyR * 0.08 : galaxyR * (0.24 + 0.068 * hRank);
      if (hRank > 0 && bridgeW[i] > 0) {
        const tx = bridgeX[i] / bridgeW[i] - baseX;
        const ty = bridgeY[i] / bridgeW[i] - baseY;
        const tz = is3D ? bridgeZ[i] / bridgeW[i] - baseZ : 0;
        const tLen = Math.hypot(tx, ty, tz) || 1;
        const jAng = (hashUnit(i * 47 + c * 19) - 0.5) * 0.7;
        const ux = tx / tLen;
        const uy = ty / tLen;
        px = baseX + (ux * Math.cos(jAng) - uy * Math.sin(jAng)) * hubR;
        py = baseY + (ux * Math.sin(jAng) + uy * Math.cos(jAng)) * hubR;
        pz = is3D ? baseZ + (tz / tLen) * hubR : 0;
      } else if (is3D) {
        const zDir = 1 - ((hRank + 0.5) / MAX_LOCAL_HUBS) * 2;
        const xyR = Math.sqrt(Math.max(0, 1 - zDir * zDir));
        const ang = goldenAngle * hRank + c * 1.37;
        px = baseX + Math.cos(ang) * xyR * hubR;
        py = baseY + Math.sin(ang) * xyR * hubR;
        pz = baseZ + zDir * hubR;
      } else {
        const ang = goldenAngle * hRank + c * 1.37;
        px = baseX + Math.cos(ang) * hubR;
        py = baseY + Math.sin(ang) * hubR;
        pz = 0;
      }
      cx = px;
      cy = py;
      cz = pz;
    } else {
      // Shift each seed toward the weighted center of its external neighbors.
      // Bound the offset in local radii so even a faraway hub cannot tear the group apart.
      if (bridgeW[i] > 0) {
        const dx = bridgeX[i] / bridgeW[i] - baseX;
        const dy = bridgeY[i] / bridgeW[i] - baseY;
        const dz = is3D ? bridgeZ[i] / bridgeW[i] - baseZ : 0;
        const weight = bridgeW[i] / (bridgeW[i] + 4);
        const scale = weight * Math.min(0.34, 0.85 * galaxyR / (Math.sqrt(dx * dx + dy * dy + dz * dz) || 1));
        cx += dx * scale;
        cy += dy * scale;
        cz += dz * scale;
      }
      const rLocal = localR * (-Math.log(1 - uR * 0.96)) * 0.40 * hubPull;
      if (is3D) {
        const xyR = Math.sqrt(Math.max(0, 1 - uZ * uZ));
        px = cx + Math.cos(uAng) * xyR * rLocal;
        py = cy + Math.sin(uAng) * xyR * rLocal;
        pz = cz + uZ * rLocal;
      } else {
        px = cx + Math.cos(uAng) * rLocal;
        py = cy + Math.sin(uAng) * rLocal;
        pz = 0;
      }
    }

    posX[i] = px;
    posY[i] = py;
    posZ[i] = pz;
    anchorX[i] = cx;
    anchorY[i] = cy;
    anchorZ[i] = cz;
  }

  // Relax the backbone first. Single-link leaves are placed around their hubs below.
  const accX = new Float32Array(N);
  const accY = new Float32Array(N);
  const accZ = new Float32Array(N);
  const accW = new Float32Array(N);
  const neighborWeight = new Float32Array(N);
  for (let i = 0; i < N; i++) neighborWeight[i] = 1 + Math.log1p(nodeDegree[i]) * 0.16;
  const sweeps = 3;
  const crossRelaxW = 0.12;
  const sameSubRelaxW = 1.40;
  const relaxBlend = 0.45;

  for (let sweep = 0; sweep < sweeps; sweep++) {
    accX.fill(0);
    accY.fill(0);
    if (is3D) accZ.fill(0);
    accW.fill(0);

    for (let e = 0; e < edgeCount; e++) {
      const u = edges[e * 2];
      const v = edges[e * 2 + 1];
      if (u >= N || v >= N || u === v) continue;
      const baseW = (edgeFlags[e] & 1) ? 2.2 : 1.0;
      const sameC = clusterIds[u] === clusterIds[v];
      let w: number;
      if (sameC) {
        w = hasSubHierarchy && subClusterIds[u] === subClusterIds[v] ? baseW * sameSubRelaxW : baseW;
      } else {
        w = baseW * crossRelaxW;
      }
      if (u === rootIdx || v === rootIdx) w *= 0.45;

      const wu = w * neighborWeight[v];
      const wv = w * neighborWeight[u];
      if (nodeDegree[u] >= 2) {
        accX[u] += posX[v] * wu;
        accY[u] += posY[v] * wu;
        if (is3D) accZ[u] += posZ[v] * wu;
        accW[u] += wu;
      }
      if (nodeDegree[v] >= 2) {
        accX[v] += posX[u] * wv;
        accY[v] += posY[u] * wv;
        if (is3D) accZ[v] += posZ[u] * wv;
        accW[v] += wv;
      }
    }

    for (let i = 0; i < N; i++) {
      if (i === rootIdx || nodeDegree[i] < 2) continue;
      const w = accW[i];
      if (w <= 0) continue;
      const nx = accX[i] / w;
      const ny = accY[i] / w;
      const nz = is3D ? accZ[i] / w : 0;
      const anchorKeep = hubSeedRank[i] >= 0 ? 0.56 : 0.24 + 0.24 * (1 - nodeInvDegPow[i]);
      const blend = relaxBlend * (1 - anchorKeep);
      const selfKeep = 1 - blend - anchorKeep;
      posX[i] = posX[i] * selfKeep + nx * blend + anchorX[i] * anchorKeep;
      posY[i] = posY[i] * selfKeep + ny * blend + anchorY[i] * anchorKeep;
      if (is3D) {
        posZ[i] = posZ[i] * selfKeep + nz * blend + anchorZ[i] * anchorKeep;
      }
    }
  }

  // Place leaves around their relaxed neighbor.
  for (let i = 0; i < N; i++) {
    if (i === rootIdx || nodeDegree[i] !== 1) continue;
    const p = leafParent[i];
    if (p < 0 || p >= N || p === rootIdx) continue;
    const c = clusterIds[i];
    if (clusterIds[p] !== c) continue;
    const slot = c < slotLen ? clusterToSlot[c] : -1;
    const hasSlot = slot >= 0 && slot < sectorCount;
    const galaxyR = hasSlot ? slotRadius[slot] : 36;
    const sc = hasSubHierarchy ? subClusterIds[i] : 0;
    const cloudR = Math.max(
      14,
      Math.min(
        galaxyR * 0.52,
        (hasSubHierarchy && sc < sCount && subPlaced[sc] === 1 ? subSpread[sc] : galaxyR * 0.45) * 0.62
      )
    );
    const uR = hashUnit((i + 1) * 2654435761 ^ 0x517cc1b7);
    const uAng = hashUnit((i + 1) * 3812015801 ^ 0x85ebca6b) * Math.PI * 2;
    const rCloud = cloudR * (-Math.log(1 - uR * 0.985)) * 0.55;
    // Give each leaf an individual position along the parent-to-group axis.
    const blend = 0.22 + 0.73 * hashUnit(i * 181 + 3);
    const bx = posX[p] * blend + anchorX[i] * (1 - blend);
    const by = posY[p] * blend + anchorY[i] * (1 - blend);
    const bz = is3D ? posZ[p] * blend + anchorZ[i] * (1 - blend) : 0;
    if (is3D) {
      const uz = hashUnit((i + 1) * 2246822519 ^ 0xc2b2ae35) * 2 - 1;
      const xyR = Math.sqrt(Math.max(0, 1 - uz * uz));
      posX[i] = bx + Math.cos(uAng) * xyR * rCloud;
      posY[i] = by + Math.sin(uAng) * xyR * rCloud;
      posZ[i] = bz + uz * rCloud;
    } else {
      posX[i] = bx + Math.cos(uAng) * rCloud;
      posY[i] = by + Math.sin(uAng) * rCloud;
      posZ[i] = 0;
    }
  }

  // Restore RMS spread after the local relaxation.
  const M = majorClusterCount;
  if (M > 0) {
    const sumX = new Float64Array(M);
    const sumY = new Float64Array(M);
    const sumZ = new Float64Array(M);
    const cnt = new Uint32Array(M);
    for (let i = 0; i < N; i++) {
      if (i === rootIdx) continue;
      const c = clusterIds[i];
      const s = c < slotLen ? clusterToSlot[c] : -1;
      if (s >= 0 && s < M) {
        sumX[s] += posX[i];
        sumY[s] += posY[i];
        if (is3D) sumZ[s] += posZ[i];
        cnt[s]++;
      }
    }
    for (let s = 0; s < M; s++) {
      if (cnt[s] > 0) {
        sumX[s] /= cnt[s];
        sumY[s] /= cnt[s];
        if (is3D) sumZ[s] /= cnt[s];
      }
    }
    const sumR2 = new Float64Array(M);
    for (let i = 0; i < N; i++) {
      if (i === rootIdx) continue;
      const c = clusterIds[i];
      const s = c < slotLen ? clusterToSlot[c] : -1;
      if (s >= 0 && s < M) {
        const dx = posX[i] - sumX[s];
        const dy = posY[i] - sumY[s];
        const dz = is3D ? posZ[i] - sumZ[s] : 0;
        sumR2[s] += dx * dx + dy * dy + dz * dz;
      }
    }
    const spreadScale = new Float32Array(M).fill(1);
    const targetFrac = 0.77;
    for (let s = 0; s < M; s++) {
      if (cnt[s] < 8) continue;
      const rms = Math.sqrt(sumR2[s] / cnt[s]);
      const targetRms = slotRadius[s] * targetFrac;
      if (rms > 1e-3 && rms < targetRms * 0.94) {
        spreadScale[s] = Math.min(2.15, targetRms / rms);
      }
    }

    for (let i = 0; i < N; i++) {
      if (i === rootIdx) continue;
      const c = clusterIds[i];
      const s = c < slotLen ? clusterToSlot[c] : -1;
      if (s >= 0 && s < M) {
        const sc = spreadScale[s];
        if (sc !== 1) {
          posX[i] = sumX[s] + (posX[i] - sumX[s]) * sc;
          posY[i] = sumY[s] + (posY[i] - sumY[s]) * sc;
          if (is3D) posZ[i] = sumZ[s] + (posZ[i] - sumZ[s]) * sc;
        }
      }
    }
  }

  // Place root organically inside its own primary sub-cluster (never averaging across separated
  // lobes, which would pull root into the empty void between sub-clusters in 2D/3D).
  if (rootIdx >= 0 && rootIdx < N) {
    const rootC = clusterIds[rootIdx];
    const rootSc = hasSubHierarchy ? subClusterIds[rootIdx] : -1;
    let rSubX = 0;
    let rSubY = 0;
    let rSubZ = 0;
    let rSubW = 0;
    let rClusX = 0;
    let rClusY = 0;
    let rClusZ = 0;
    let rClusW = 0;
    for (let e = 0; e < edgeCount; e++) {
      const u = edges[e * 2];
      const v = edges[e * 2 + 1];
      const other = u === rootIdx ? v : v === rootIdx ? u : -1;
      if (other >= 0 && other < N && clusterIds[other] === rootC) {
        const w = (edgeFlags[e] & 1) ? 2.5 : 1.0;
        rClusX += posX[other] * w;
        rClusY += posY[other] * w;
        if (is3D) rClusZ += posZ[other] * w;
        rClusW += w;
        if (rootSc >= 0 && subClusterIds[other] === rootSc) {
          rSubX += posX[other] * w;
          rSubY += posY[other] * w;
          if (is3D) rSubZ += posZ[other] * w;
          rSubW += w;
        }
      }
    }
    if (rSubW > 0) {
      posX[rootIdx] = rSubX / rSubW;
      posY[rootIdx] = rSubY / rSubW;
      posZ[rootIdx] = is3D ? rSubZ / rSubW : 0;
    } else if (rootSc >= 0 && rootSc < sCount && subPlaced[rootSc] === 1) {
      posX[rootIdx] = (sectorX[0] ?? 0) + subOffX[rootSc];
      posY[rootIdx] = (sectorY[0] ?? 0) + subOffY[rootSc];
      posZ[rootIdx] = is3D ? (sectorZ[0] ?? 0) + subOffZ[rootSc] : 0;
    } else if (rClusW > 0) {
      posX[rootIdx] = rClusX / rClusW;
      posY[rootIdx] = rClusY / rClusW;
      posZ[rootIdx] = is3D ? rClusZ / rClusW : 0;
    }
  }

  rebuildSlotMembership();

  velX.fill(0);
  velY.fill(0);
  velZ.fill(0);
}

function computeGridRepulsion(repulsionStrength: number): void {
  const phase = gridPhase++;
  const M = majorClusterCount;
  if (M > 1 && slotOffsets.length === M + 1 && slotMembers.length > 0) {
    // Separate grids keep the spatial resolution local to each community.
    repX.fill(0);
    repY.fill(0);
    if (is3D) repZ.fill(0);
    const targetRepF = is3D ? 3.3 : 2.20;
    for (let s = 0; s < M; s++) {
      const start = slotOffsets[s];
      const end = slotOffsets[s + 1];
      const cnt = end - start;
      if (cnt <= 1) continue;
      const R = Math.max(32, slotRadius[s]);
      const usableGrid = is3D
        ? cnt >= 15_000
          ? 10
          : cnt >= 2_000
            ? 8
            : 6
        : cnt >= 15_000
          ? 24
          : cnt >= 3_000
            ? 18
            : cnt >= 400
              ? 14
              : 10;
      const repS =
        (targetRepF * Math.pow(R / 150, 0.45) * R * R) / Math.max(1, slotMass[s]);
      gridRepulsionSolver.computeSubset({
        members: slotMembers,
        start,
        end,
        usableGrid,
        is3D,
        repulsionStrength: repS,
        phase: phase + s * 0.37,
        maxBoxHalf: R * 2.4,
        posX,
        posY,
        posZ,
        nodeWeight,
        pinnedMask,
        repX,
        repY,
        repZ,
      });
    }
    return;
  }

  gridRepulsionSolver.compute({
    nodeCount: N,
    is3D,
    repulsionStrength,
    phase,
    posX,
    posY,
    posZ,
    nodeWeight,
    pinnedMask,
    repX,
    repY,
    repZ,
  });
}

function stepPhysics(): void {
  if (N <= 1) return;

  // Use linear-time grid repulsion for large graphs, Barnes-Hut for smaller ones.
  const repulsion = N > 40_000 ? 68 : N > 15_000 ? 92 : N > 5_000 ? 145 : N > 1_500 ? 220 : 290;
  if (N > 8_000) {
    const repStride = N > 150_000 ? 4 : N > 40_000 ? 2 : 1;
    if (tickCount % repStride === 0) {
      computeGridRepulsion(repulsion);
    }
  } else {
    const theta = N > 5_000 ? 1.38 : N > 1_500 ? 1.05 : 0.8;
    computeBarnesHutRepulsion(theta * theta, repulsion);
  }
  tickCount++;

  for (let i = 0; i < N; i++) {
    if (pinnedMask !== null && pinnedMask[i] === 1) continue;
    velX[i] += repX[i] * alpha;
    velY[i] += repY[i] * alpha;
    if (is3D) velZ[i] += repZ[i] * alpha;
  }

  // Stronger attraction for mutual follows and ties inside a subgroup.
  const edgeCount = edges.length >>> 1;
  const linLogK = (N > 3000 ? 1.25 : 1.75) * alpha;
  const hasSubs = subClusterIds.length === N && subClusterCount > 1;
  let rootNbX = 0;
  let rootNbY = 0;
  let rootNbZ = 0;
  let rootNbW = 0;
  const rootSub = hasSubs && rootIdx >= 0 && rootIdx < N ? subClusterIds[rootIdx] : -1;

  for (let e = 0; e < edgeCount; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    const uPinned = pinnedMask !== null && pinnedMask[u] === 1;
    const vPinned = pinnedMask !== null && pinnedMask[v] === 1;
    if (uPinned && vPinned) continue;
    const dx = posX[v] - posX[u];
    const dy = posY[v] - posY[u];
    const dz = is3D ? posZ[v] - posZ[u] : 0;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz + 1.0);
    if ((u === rootIdx || v === rootIdx) && clusterIds[u] === clusterIds[v] &&
        (!hasSubs || subClusterIds[u] === subClusterIds[v])) {
      const isMutual = (edgeFlags[e] & 1) !== 0;
      const other = u === rootIdx ? v : u;
      const rw = isMutual ? 2.5 : 1.0;
      rootNbX += posX[other] * rw;
      rootNbY += posY[other] * rw;
      if (is3D) rootNbZ += posZ[other] * rw;
      rootNbW += rw;
    }

    const pull = (Math.log1p(dist * 0.085) / dist) * linLogK * springStrength[e];
    const baseFx = dx * pull;
    const baseFy = dy * pull;
    const baseFz = dz * pull;

    if (!uPinned) {
      const wu = springResponse[u];
      velX[u] += baseFx * wu;
      velY[u] += baseFy * wu;
      if (is3D) velZ[u] += baseFz * wu;
    }
    if (!vPinned) {
      const wv = springResponse[v];
      velX[v] -= baseFx * wv;
      velY[v] -= baseFy * wv;
      if (is3D) velZ[v] -= baseFz * wv;
    }
  }

  // Compute live centroids of tracked clusters (slot 0 = root's community) and gentle inter-cluster separation
  const M = majorClusterCount;
  const useLiveSubCentroids =
    hasSubs && subClusterCount <= subCentroidCap;
  if (useLiveSubCentroids) {
    subSumX.fill(0, 0, subClusterCount);
    subSumY.fill(0, 0, subClusterCount);
    if (is3D) subSumZ.fill(0, 0, subClusterCount);
    subCnt.fill(0, 0, subClusterCount);
  }
  if (M > 1) {
    for (let s = 0; s < M; s++) {
      cSumX[s] = 0;
      cSumY[s] = 0;
      cSumZ[s] = 0;
      cCnt[s] = 0;
      cPushX[s] = 0;
      cPushY[s] = 0;
      cPushZ[s] = 0;
    }
    const slotLen = clusterToSlot.length;
    for (let i = 0; i < N; i++) {
      if (i === rootIdx) continue;
      const c = clusterIds[i];
      if (c < slotLen) {
        const s = clusterToSlot[c];
        if (s >= 0 && s < M) {
          cSumX[s] += posX[i];
          cSumY[s] += posY[i];
          if (is3D) cSumZ[s] += posZ[i];
          cCnt[s]++;
        }
      }
      if (useLiveSubCentroids) {
        const sc = subClusterIds[i];
        if (sc < subClusterCount && subActiveMask[sc] === 1) {
          subSumX[sc] += posX[i];
          subSumY[sc] += posY[i];
          if (is3D) subSumZ[sc] += posZ[i];
          subCnt[sc]++;
        }
      }
    }
    for (let s = 0; s < M; s++) {
      if (cCnt[s] > 0) {
        cSumX[s] /= cCnt[s];
        cSumY[s] /= cCnt[s];
        if (is3D) cSumZ[s] /= cCnt[s];
      }
    }
    if (useLiveSubCentroids) {
      for (let sc = 0; sc < subClusterCount; sc++) {
        if (subCnt[sc] > 0) {
          subSumX[sc] /= subCnt[sc];
          subSumY[sc] /= subCnt[sc];
          if (is3D) subSumZ[sc] /= subCnt[sc];
        }
      }
    }

    // Soft non-overlap ONLY between cluster centroids: gives adjacent galaxies generous dark space between them
    const sepK = 0.050 * alpha;
    const sepMult = 1.30;
    for (let a = 0; a < M; a++) {
      if (cCnt[a] === 0) continue;
      const ra = slotRadius[a];
      for (let b = a + 1; b < M; b++) {
        if (cCnt[b] === 0) continue;
        const dx = cSumX[a] - cSumX[b];
        const dy = cSumY[a] - cSumY[b];
        const dz = is3D ? cSumZ[a] - cSumZ[b] : 0;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        const pairMinSep = (ra + slotRadius[b]) * sepMult;
        if (dist < pairMinSep) {
          const push = ((pairMinSep - dist) / dist) * sepK;
          cPushX[a] += dx * push;
          cPushY[a] += dy * push;
          cPushZ[a] += dz * push;
          cPushX[b] -= dx * push;
          cPushY[b] -= dy * push;
          cPushZ[b] -= dz * push;
        }
      }
    }
  }

  // Weak global centering and local, degree-dependent gravity.
  const centerK = 0.0011 * alpha;
  const damping = 0.76;
  const maxSpeed = 28;
  const slotLen = clusterToSlot.length;

  for (let i = 0; i < N; i++) {
    // During incremental patches, keep already-settled existing stars (including root) strictly
    // anchored at their exact coordinates so live updates never jolt or shift the visible graph.
    if (pinnedMask !== null && pinnedMask[i] === 1) {
      velX[i] = 0;
      velY[i] = 0;
      velZ[i] = 0;
      continue;
    }

    if (i === rootIdx) {
      // Let root ride organically inside its own glowing sub-cluster / direct neighbors rather than
      // sitting in an empty void between separated lobes of a multi-core nebula.
      const pull = 0.18;
      const hasRootSub =
        useLiveSubCentroids &&
        rootSub >= 0 &&
        rootSub < subClusterCount &&
        subActiveMask[rootSub] === 1 &&
        subCnt[rootSub] >= 4;
      if (rootNbW > 0 && hasRootSub) {
        const tx = (rootNbX / rootNbW) * 0.65 + subSumX[rootSub] * 0.35;
        const ty = (rootNbY / rootNbW) * 0.65 + subSumY[rootSub] * 0.35;
        const tz = is3D ? (rootNbZ / rootNbW) * 0.65 + subSumZ[rootSub] * 0.35 : 0;
        posX[i] += (tx - posX[i]) * pull;
        posY[i] += (ty - posY[i]) * pull;
        posZ[i] = is3D ? posZ[i] + (tz - posZ[i]) * pull : 0;
      } else if (rootNbW > 0) {
        posX[i] += (rootNbX / rootNbW - posX[i]) * pull;
        posY[i] += (rootNbY / rootNbW - posY[i]) * pull;
        posZ[i] = is3D ? posZ[i] + (rootNbZ / rootNbW - posZ[i]) * pull : 0;
      } else if (hasRootSub) {
        posX[i] += (subSumX[rootSub] - posX[i]) * pull;
        posY[i] += (subSumY[rootSub] - posY[i]) * pull;
        posZ[i] = is3D ? posZ[i] + (subSumZ[rootSub] - posZ[i]) * pull : 0;
      } else if (M > 0 && cCnt[0] > 0) {
        posX[i] += (cSumX[0] - posX[i]) * pull;
        posY[i] += (cSumY[0] - posY[i]) * pull;
        posZ[i] = is3D ? posZ[i] + (cSumZ[0] - posZ[i]) * pull : 0;
      }
      velX[i] = 0;
      velY[i] = 0;
      velZ[i] = 0;
      continue;
    }

    const x = posX[i];
    const y = posY[i];
    const z = is3D ? posZ[i] : 0;

    let ax = -x * centerK;
    let ay = -y * centerK;
    let az = is3D ? -z * centerK : 0;

    const c = clusterIds[i];
    const s = c < slotLen ? clusterToSlot[c] : -1;
    if (M > 1 && s >= 0 && s < M && cCnt[s] > 0) {
      const rx = x - cSumX[s];
      const ry = y - cSumY[s];
      const rz = is3D ? z - cSumZ[s] : 0;
      const rC = Math.sqrt(rx * rx + ry * ry + rz * rz + 256);
      const coreScale = Math.max(36, slotRadius[s] * 0.68);
      const coreGrad = 0.36 + 1.90 * (1 - nodeInvDegPow[i]);
      const gPull = ((0.0055 * alpha) * coreGrad * coreScale) / (rC + coreScale * 0.85);
      ax += -rx * gPull + cPushX[s];
      ay += -ry * gPull + cPushY[s];
      if (is3D) az += -rz * gPull + cPushZ[s];

      if (useLiveSubCentroids) {
        const sc = subClusterIds[i];
        if (sc < subClusterCount && subActiveMask[sc] === 1 && subCnt[sc] >= 8) {
          const sdx = x - subSumX[sc];
          const sdy = y - subSumY[sc];
          const sdz = is3D ? z - subSumZ[sc] : 0;
          const sR = Math.sqrt(sdx * sdx + sdy * sdy + sdz * sdz + 144);
          const subScale = coreScale * 0.50;
          const sPull = (0.0155 * alpha * coreGrad * subScale) / (sR + subScale * 0.62);
          ax += -sdx * sPull;
          ay += -sdy * sPull;
          if (is3D) az += -sdz * sPull;
        }
      }
    }

    let vx = (velX[i] + ax) * damping;
    let vy = (velY[i] + ay) * damping;
    let vz = is3D ? (velZ[i] + az) * damping : 0;

    const speedSq = vx * vx + vy * vy + vz * vz;
    if (speedSq > maxSpeed * maxSpeed) {
      const s = maxSpeed / Math.sqrt(speedSq);
      vx *= s;
      vy *= s;
      vz *= s;
    }

    velX[i] = vx;
    velY[i] = vy;
    velZ[i] = vz;
    posX[i] = x + vx;
    posY[i] = y + vy;
    posZ[i] = is3D ? z + vz : posZ[i] * 0.82;
  }

  const decay =
    pinnedMask !== null
      ? 0.915
      : N > 150_000
        ? 0.85
        : N > 40_000
          ? 0.89
          : N > 15_000
            ? 0.924
            : N > 5_000
              ? 0.94
              : N > 1_500
                ? 0.974
                : 0.980;
  alpha *= decay;
}

function emitPositions(settled: boolean, settleMs?: number): void {
  const out = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    out[i * 3] = posX[i];
    out[i * 3 + 1] = posY[i];
    out[i * 3 + 2] = is3D ? posZ[i] : 0;
  }
  const msg: LayoutWorkerOut = {
    type: "positions",
    runId,
    positions: out,
    alpha,
    settled,
    ...(typeof settleMs === "number" ? { settleMs } : {}),
  };
  self.postMessage(msg, [out.buffer]);
}

function clearLoop(): void {
  if (timerId !== null) {
    clearTimeout(timerId);
    timerId = null;
  }
}

let lastProgressMs = 0;

function emitLayoutProgress(stage: string, progress: number, force = false): void {
  const now = performance.now();
  if (!force && now - lastProgressMs < 32) return;
  lastProgressMs = now;
  const msg: LayoutWorkerOut = {
    type: "progress",
    runId,
    stage,
    progress: Math.max(0, Math.min(1, progress)),
  };
  self.postMessage(msg);
}

const PRESETTLE_NODE_THRESHOLD = 5_000;

function preSettleTicks(
  maxTicks: number,
  minAlpha = 0.008,
  onTick?: (completed: number, total: number) => void
): void {
  for (let t = 0; t < maxTicks && alpha > minAlpha; t++) {
    stepPhysics();
    onTick?.(t + 1, maxTicks);
  }
}

function loop(): void {
  clearLoop();
  if (paused || N === 0) return;

  const t0 = performance.now();
  const ticks = N <= 800 ? 2 : 1;
  for (let t = 0; t < ticks && alpha > 0.006; t++) {
    stepPhysics();
  }

  const settled = alpha <= 0.006;
  const now = performance.now();
  const emitInterval = N > 12_000 ? 24 : 16;
  if (settled || now - lastEmitMs >= emitInterval) {
    lastEmitMs = now;
    emitPositions(settled);
  }

  if (!settled) {
    const elapsed = now - t0;
    timerId = setTimeout(loop, Math.max(4, 16 - elapsed));
  }
}

function hasValidSeedPositions(
  seedPositions: Float32Array,
  nodeCount: number,
  rootIndex: number,
  mode3D: boolean
): boolean {
  if (nodeCount <= 0 || seedPositions.length < nodeCount * 3) return false;
  if (nodeCount === 1) {
    return (
      Number.isFinite(seedPositions[0]) &&
      Number.isFinite(seedPositions[1]) &&
      Number.isFinite(seedPositions[2])
    );
  }
  let nonZeroNonRoot = 0;
  let maxR2 = 0;
  for (let i = 0; i < nodeCount; i++) {
    const o = i * 3;
    const x = seedPositions[o];
    const y = seedPositions[o + 1];
    const z = seedPositions[o + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
    if (i === rootIndex) continue;
    const r2 = x * x + y * y + (mode3D ? z * z : 0);
    if (r2 > 1e-4) nonZeroNonRoot++;
    if (r2 > maxR2) maxR2 = r2;
  }
  const nonRootCount = rootIndex >= 0 && rootIndex < nodeCount ? nodeCount - 1 : nodeCount;
  return nonZeroNonRoot >= Math.max(1, Math.ceil(nonRootCount * 0.5)) && maxR2 >= 1;
}

function runFreshLayout(msg: Extract<LayoutWorkerIn, { type: "start" | "patch" }>): void {
  clearLoop();
  pinnedMask = null;
  runId = msg.runId;
  N = msg.nodeCount;
  rootIdx = msg.rootIndex;
  is3D = msg.is3D;
  topology = msg.topology;
  edges = msg.edges;
  edgeFlags = msg.edgeFlags;

  posX = new Float32Array(N);
  posY = new Float32Array(N);
  posZ = new Float32Array(N);
  velX = new Float32Array(N);
  velY = new Float32Array(N);
  velZ = new Float32Array(N);
  repX = new Float32Array(N);
  repY = new Float32Array(N);
  repZ = new Float32Array(N);
  nodeWeight = new Float32Array(N);

  // Run Louvain community detection before seeding organic layout positions
  emitLayoutProgress("Finding communities", 0.02, true);
  const comm = detectCommunities(N, topology.edges, topology.edgeFlags, rootIdx, 1.12, (p) => {
    emitLayoutProgress("Finding communities", 0.02 + p * 0.4);
  });
  clusterIds = comm.clusterIds;
  clusterCount = comm.clusterCount;
  subClusterIds = comm.subClusterIds;
  subClusterCount = comm.subClusterCount;

  const subIdsOut = subClusterIds.slice();
  const clusterIdsOut = clusterIds.slice();
  const clusterSizesOut = comm.clusterSizes.slice();
  const rootClusterIdsOut = comm.rootClusterIds.slice();
  const rootClusterSharesOut = comm.rootClusterShares.slice();
  const clusterMsg: LayoutWorkerOut = {
    type: "clusters",
    runId,
    clusterIds: clusterIdsOut,
    subClusterIds: subIdsOut,
    bridges: computeCommunityBridges(topology, clusterIds, comm.clusterSizes, MAX_SECTOR_CLUSTERS),
    clusterCount,
    clusterSizes: clusterSizesOut,
    rootClusterIds: rootClusterIdsOut,
    rootClusterShares: rootClusterSharesOut,
  };
  self.postMessage(clusterMsg, [
    clusterIdsOut.buffer,
    subIdsOut.buffer,
    clusterSizesOut.buffer,
    rootClusterIdsOut.buffer,
    rootClusterSharesOut.buffer,
  ]);

  lastDistances = msg.distances;
  lastFollowerCounts = msg.followerCounts;
  lastClusterSizes = comm.clusterSizes;
  prepareSprings();

  settleLayout();
}

function settleLayout(): void {
  clearLoop();
  tickCount = 0;
  gridPhase = 0;
  emitLayoutProgress("Arranging clusters", 0.45, true);
  const tLayoutStart = performance.now();
  initializeClusterPositions(lastDistances, lastFollowerCounts, lastClusterSizes);
  emitLayoutProgress("Settling layout", 0.56, true);
  alpha = 1.0;
  lastEmitMs = 0;
  if (N > PRESETTLE_NODE_THRESHOLD) {
    // Settle large graphs offscreen and transfer one frame.
    preSettleTicks(N > 150_000 ? 20 : N > 40_000 ? 28 : 44, 0.01, (done, total) => {
      emitLayoutProgress("Settling layout", 0.56 + 0.43 * (done / total));
    });
    alpha = 0;
    emitLayoutProgress("Settling layout", 1, true);
    emitPositions(true, performance.now() - tLayoutStart);
  } else {
    // Small/medium graphs: warm up 10 ticks so it starts organic, then settle at silky 60fps.
    if (N > 1) {
      preSettleTicks(10, 0.02, (done, total) => {
        emitLayoutProgress("Settling layout", 0.56 + 0.43 * (done / total));
      });
    }
    emitLayoutProgress("Settling layout", 1, true);
    emitPositions(N <= 1 || alpha <= 0.006, performance.now() - tLayoutStart);
    if (!paused && N > 1 && alpha > 0.006) {
      timerId = setTimeout(loop, 8);
    }
  }
}

self.onmessage = (event: MessageEvent<LayoutWorkerIn>) => {
  const msg = event.data;
  switch (msg.type) {
    case "start": {
      runFreshLayout(msg);
      break;
    }
    case "patch": {
      if (
        msg.nodeCount > 1 &&
        (msg.clusterCount <= 0 ||
          !hasValidSeedPositions(msg.seedPositions, msg.nodeCount, msg.rootIndex, msg.is3D))
      ) {
        runFreshLayout(msg);
        break;
      }
      clearLoop();
      runId = msg.runId;
      N = msg.nodeCount;
      rootIdx = msg.rootIndex;
      is3D = msg.is3D;
      topology = msg.topology;
      edges = msg.edges;
      edgeFlags = msg.edgeFlags;
      clusterIds = msg.clusterIds;
      clusterCount = msg.clusterCount;
      subClusterIds = msg.subClusterIds;
      subClusterCount = 0;
      for (const sc of subClusterIds) subClusterCount = Math.max(subClusterCount, sc + 1);
      self.postMessage({
        type: "bridges",
        runId,
        bridges: computeCommunityBridges(topology, clusterIds, msg.clusterSizes, MAX_SECTOR_CLUSTERS),
      } satisfies LayoutWorkerOut);
      ensureSubCentroidBuffers(Math.max(1, subClusterCount));
      subActiveMask.fill(0, 0, Math.max(1, subClusterCount));
      pinnedMask = msg.pinnedMask;

      layoutScale = Math.max(1, Math.pow(N / 450, 0.36));
      posX = new Float32Array(N);
      posY = new Float32Array(N);
      posZ = new Float32Array(N);
      velX = new Float32Array(N);
      velY = new Float32Array(N);
      velZ = new Float32Array(N);
      repX = new Float32Array(N);
      repY = new Float32Array(N);
      repZ = new Float32Array(N);
      nodeWeight = new Float32Array(N);
      prepareSprings();
      tickCount = 0;
      gridPhase = 0;

      for (let i = 0; i < N; i++) {
        posX[i] = msg.seedPositions[i * 3];
        posY[i] = msg.seedPositions[i * 3 + 1];
        posZ[i] = msg.seedPositions[i * 3 + 2];
        const d = Math.min(msg.distances[i], 15);
        nodeWeight[i] = d === 0 ? 5.5 : 1.0 + Math.log10(msg.followerCounts[i] + 1) * 0.58;
      }

      lastDistances = msg.distances;
      lastFollowerCounts = msg.followerCounts;
      lastClusterSizes = msg.clusterSizes;
      buildClusterSlots(msg.clusterSizes);
      rebuildSlotMembership();

      let hasUnpinned = false;
      for (let i = 0; i < N; i++) {
        if (pinnedMask[i] === 0) {
          hasUnpinned = true;
          break;
        }
      }

      if (!hasUnpinned || !msg.hasChanges || N <= 1) {
        alpha = 0;
        emitPositions(true);
      } else if (N > PRESETTLE_NODE_THRESHOLD) {
        alpha = 0.28;
        preSettleTicks(20, 0.015);
        alpha = 0;
        emitPositions(true);
      } else {
        alpha = 0.28;
        lastEmitMs = 0;
        emitPositions(false);
        if (!paused) {
          timerId = setTimeout(loop, 8);
        }
      }
      break;
    }
    case "setMode": {
      if (is3D === msg.is3D) break;
      pinnedMask = null;
      is3D = msg.is3D;
      if (N === 0) break;
      // Reuse the partition and the same deterministic solve on both mode changes.
      settleLayout();
      break;
    }
    case "setPaused": {
      paused = msg.paused;
      if (paused) clearLoop();
      else if (alpha > 0.006 && N > 1) loop();
      break;
    }
    case "reheat": {
      pinnedMask = null;
      alpha = 0.85;
      if (!paused && N > 1) loop();
      break;
    }
    case "getBridgeMembers": {
      if (!topology || clusterIds.length !== N || lastFollowerCounts.length !== N) {
        self.postMessage({
          type: "bridgeMembers",
          runId,
          requestId: msg.requestId,
          a: msg.a,
          b: msg.b,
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
        } satisfies LayoutWorkerOut);
        break;
      }
      const res = extractBridgeMembers(
        topology,
        clusterIds,
        lastFollowerCounts,
        msg.a,
        msg.b,
        msg.limit ?? 600
      );
      self.postMessage(
        {
          type: "bridgeMembers",
          runId,
          requestId: msg.requestId,
          a: msg.a,
          b: msg.b,
          members: res.members,
          masks: res.masks,
          totalAll: res.totalAll,
          totalMutual: res.totalMutual,
          totalAToB: res.totalAToB,
          totalBToA: res.totalBToA,
          pairs: res.pairs,
          mutual: res.mutual,
          aToB: res.aToB,
          bToA: res.bToA,
        } satisfies LayoutWorkerOut,
        [res.members.buffer, res.masks.buffer]
      );
      break;
    }
    case "stop": {
      clearLoop();
      N = 0;
      break;
    }
  }
};
