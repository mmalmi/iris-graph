/// <reference lib="webworker" />

// Dedicated Web Worker running fast Louvain community detection + a zero-GC
// 3D / 2D Barnes-Hut force-directed layout with cluster-separating springs.
// Uses pre-allocated flat TypedArrays for the Octree/Quadtree so 500–15,000 nodes
// settle into distinct organic communities without ever touching the UI thread.

import { detectCommunities } from "./community";
import { GridRepulsionSolver } from "./gridRepulsion";
import type { GraphLayoutAlgorithm } from "../utils/settings";

export type LayoutWorkerIn =
  | {
      type: "start";
      runId: number;
      nodeCount: number;
      rootIndex: number;
      is3D: boolean;
      maxClusters?: number;
      layoutAlgorithm?: GraphLayoutAlgorithm;
      distances: Uint8Array;
      followerCounts: Uint32Array;
      edges: Uint32Array;
      edgeFlags: Uint8Array;
    }
  | {
      type: "patch";
      runId: number;
      nodeCount: number;
      rootIndex: number;
      is3D: boolean;
      maxClusters?: number;
      layoutAlgorithm?: GraphLayoutAlgorithm;
      distances: Uint8Array;
      followerCounts: Uint32Array;
      edges: Uint32Array;
      edgeFlags: Uint8Array;
      seedPositions: Float32Array;
      clusterIds: Uint16Array;
      clusterCount: number;
      clusterSizes: Uint32Array;
      pinnedMask: Uint8Array;
      hasChanges: boolean;
    }
  | { type: "setMode"; is3D: boolean }
  | { type: "setMaxClusters"; maxClusters: number }
  | { type: "setLayoutAlgorithm"; layoutAlgorithm: GraphLayoutAlgorithm }
  | { type: "setPaused"; paused: boolean }
  | { type: "reheat" }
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
let clusterIds: Uint16Array = new Uint16Array(0);
let clusterCount = 0;
let subClusterIds: Uint32Array = new Uint32Array(0);
let subClusterCount = 0;
let maxClustersLimit = 0;
let layoutAlgorithm: GraphLayoutAlgorithm = "natural";
let majorClusterCount = 0;
let slotMorphology = new Uint8Array(0); // For "natural": 0=elliptical, 1=irregular nebula, 2=flocculent shear
let subCentroidCap = 0;
let subSumX = new Float64Array(0);
let subSumY = new Float64Array(0);
let subSumZ = new Float64Array(0);
let subCnt = new Uint32Array(0);
let subActiveMask = new Uint8Array(0);
let rootClusterId = 0;
let clusterToSlot = new Int32Array(0);
let lastClusterSizes: Uint32Array = new Uint32Array(0);
let lastRootShareIds: Uint16Array = new Uint16Array(0);
let lastRootShares: Float32Array = new Float32Array(0);
let lastDistances: Uint8Array = new Uint8Array(0);
let lastFollowerCounts: Uint32Array = new Uint32Array(0);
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
let diskUX = new Float32Array(0);
let diskUY = new Float32Array(0);
let diskUZ = new Float32Array(0);
let diskVX = new Float32Array(0);
let diskVY = new Float32Array(0);
let diskVZ = new Float32Array(0);
let diskNX = new Float32Array(0);
let diskNY = new Float32Array(0);
let diskNZ = new Float32Array(0);
let slotMass = new Float64Array(0);
let slotSize = new Uint32Array(0);
let slotArmOffset = new Float32Array(0);
let slotWinding = new Float32Array(0);
let slotArmCount = new Uint8Array(0);
let slotSwirlSign = new Int8Array(0);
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
  diskUX = new Float32Array(capacity);
  diskUY = new Float32Array(capacity);
  diskUZ = new Float32Array(capacity);
  diskVX = new Float32Array(capacity);
  diskVY = new Float32Array(capacity);
  diskVZ = new Float32Array(capacity);
  diskNX = new Float32Array(capacity);
  diskNY = new Float32Array(capacity);
  diskNZ = new Float32Array(capacity);
  slotMass = new Float64Array(capacity);
  slotSize = new Uint32Array(capacity);
  slotArmOffset = new Float32Array(capacity);
  slotWinding = new Float32Array(capacity);
  slotArmCount = new Uint8Array(capacity);
  slotSwirlSign = new Int8Array(capacity);
  slotMorphology = new Uint8Array(capacity);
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

function buildClusterSlots(
  sizes: Uint32Array,
  rootShareIds?: Uint16Array,
  rootShares?: Float32Array
): { slotOrder: number[] } {
  rootClusterId = rootIdx >= 0 && rootIdx < clusterIds.length ? clusterIds[rootIdx] : 0;
  const totalSlots = Math.max(clusterCount, rootClusterId + 1);
  clusterToSlot = new Int32Array(totalSlots).fill(-1);

  const rootShareMap = new Map<number, number>();
  if (rootShareIds && rootShares) {
    for (let i = 0; i < rootShareIds.length; i++) {
      rootShareMap.set(rootShareIds[i], rootShares[i]);
    }
  }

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

  const maxSpread = 148 * Math.pow(layoutScale, 0.54);
  for (let s = 0; s < majorClusterCount; s++) {
    const c = slotOrder[s];
    const cSize = Math.max(1, sizes[c] ?? 1);
    slotSize[s] = cSize;
    slotRadius[s] = Math.min(maxSpread, 24 + Math.sqrt(cSize) * 3.7);
    slotArmOffset[s] = hashUnit(c * 59 + 13) * Math.PI * 2;
    slotArmCount[s] = cSize >= 3500 && hashUnit(c * 107 + 29) > 0.78 ? 3 : 2;
    slotWinding[s] = 2.9 + hashUnit(c * 89 + 7) * 1.15;
    slotSwirlSign[s] = (c & 1) === 0 ? 1 : -1;
    // Deterministic tilted galactic disk orthonormal basis (u, v, n) per macro-galaxy in 3D
    if (is3D) {
      const inc = s === 0 ? 0.42 : 0.25 + hashUnit(s * 73 + 19) * 1.15;
      const az = hashUnit(s * 137 + 31) * Math.PI * 2;
      const sinI = Math.sin(inc);
      const cosI = Math.cos(inc);
      const sinA = Math.sin(az);
      const cosA = Math.cos(az);
      diskNX[s] = sinI * cosA;
      diskNY[s] = sinI * sinA;
      diskNZ[s] = cosI;
      diskUX[s] = -sinA;
      diskUY[s] = cosA;
      diskUZ[s] = 0;
      diskVX[s] = -cosI * cosA;
      diskVY[s] = -cosI * sinA;
      diskVZ[s] = sinI;
    } else {
      diskUX[s] = 1;
      diskUY[s] = 0;
      diskUZ[s] = 0;
      diskVX[s] = 0;
      diskVY[s] = 1;
      diskVZ[s] = 0;
      diskNX[s] = 0;
      diskNY[s] = 0;
      diskNZ[s] = 1;
    }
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

  const slotLen = clusterToSlot.length;
  const pairW = new Map<number, number>();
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
    pairW.set(key, (pairW.get(key) ?? 0) + w);
    crossK[a] += w;
    crossK[b] += w;
  }

  // Extract strong normalized-affinity backbone (top-K affinities per cluster) so dense weak noise
  // edges don't pull unrelated continents into a uniform ball.
  const adj: Array<Array<{ to: number; aff: number }>> = Array.from({ length: M }, () => []);
  for (const [key, w] of pairW) {
    const a = Math.floor(key / M);
    const b = key % M;
    const aff = w / Math.sqrt(Math.max(1, crossK[a] * crossK[b]));
    adj[a].push({ to: b, aff });
    adj[b].push({ to: a, aff });
  }

  const backboneMap = new Map<number, number>();
  const maxNeighborsPerCluster = M <= 12 ? 3 : M <= 32 ? 3 : 4;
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
  const minTouchMult = layoutAlgorithm === "spiral" ? 1.48 : 1.44;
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
  const targetExtent = (is3D ? 335 : 375) * layoutScale;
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

function initializeClusterPositions(
  distances: Uint8Array,
  followerCounts: Uint32Array,
  clusterSizes: Uint32Array,
  rootShareIds?: Uint16Array,
  rootShares?: Float32Array
): void {
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  layoutScale = Math.max(1, Math.pow(N / 450, 0.36));

  nodeDegree = new Uint32Array(N);
  nodeInvDegPow = new Float32Array(N);
  const edgeCount = edges.length >>> 1;
  for (let e = 0; e < edgeCount; e++) {
    nodeDegree[edges[e * 2]]++;
    nodeDegree[edges[e * 2 + 1]]++;
  }
  for (let i = 0; i < N; i++) {
    // ForceAtlas2 Dissuade Hubs: hubs stay anchored at star-forming nuclei while leaves orbit locally.
    nodeInvDegPow[i] = 1 / Math.pow(nodeDegree[i] + 1, 0.62);
  }

  const { slotOrder } = buildClusterSlots(clusterSizes, rootShareIds, rootShares);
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
  for (let e = 0; e < edgeCount; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    if (u >= N || v >= N || u === rootIdx || v === rootIdx) continue;
    const cu = clusterIds[u];
    const cv = clusterIds[v];
    if (cu === cv || cu >= cCount || cv >= cCount) continue;
    const su = cu < slotLen ? clusterToSlot[cu] : -1;
    const sv = cv < slotLen ? clusterToSlot[cv] : -1;
    const w = (edgeFlags[e] & 1) ? 2.5 : 1.0;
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

  if (layoutAlgorithm !== "spiral") {
    initializeOrganicPositions(
      distances,
      followerCounts,
      clusterSizes,
      slotOrder,
      sectorX,
      sectorY,
      sectorZ,
      tailAnchorX,
      tailAnchorY,
      tailAnchorZ
    );
    return;
  }

  // 2-level galactic structure: each macro-cluster is ONE coherent grand-design galaxy with
  // a single luminous nucleus/bulge and sweeping logarithmic spiral arms; fine Louvain
  // sub-communities sit along those arms as glowing star-forming nebulae (not nested mini-galaxies).
  const sCount = Math.max(1, subClusterCount);
  const hasSubHierarchy = subClusterIds.length === N && sCount > 1;
  const subSize = new Uint32Array(sCount);
  const subParent = new Int32Array(sCount).fill(-1);
  const subTideX = new Float64Array(sCount);
  const subTideY = new Float64Array(sCount);
  const subTideZ = new Float64Array(sCount);
  const subTideW = new Float64Array(sCount);

  if (hasSubHierarchy) {
    for (let i = 0; i < N; i++) {
      if (i === rootIdx) continue;
      const sc = subClusterIds[i];
      if (sc < sCount) {
        subSize[sc]++;
        if (subParent[sc] === -1) subParent[sc] = clusterIds[i];
      }
    }
    for (let e = 0; e < edgeCount; e++) {
      const u = edges[e * 2];
      const v = edges[e * 2 + 1];
      if (u >= N || v >= N || u === rootIdx || v === rootIdx) continue;
      const cu = clusterIds[u];
      const cv = clusterIds[v];
      if (cu === cv) continue;
      const su = cu < slotLen ? clusterToSlot[cu] : -1;
      const sv = cv < slotLen ? clusterToSlot[cv] : -1;
      const w = (edgeFlags[e] & 1) ? 2.5 : 1.0;
      const scu = subClusterIds[u];
      const scv = subClusterIds[v];
      if (su >= 0 && sv >= 0 && su < sectorCount && sv < sectorCount) {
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
  }

  // Per-macro-galaxy spiral parameters (synchronized with slot arrays so seeding and physics share exact arms)
  const galArmOffset = new Float32Array(cCount);
  const galWinding = new Float32Array(cCount);
  const galArmCount = new Uint8Array(cCount);
  const galSwirlSign = new Int8Array(cCount);
  for (let c = 0; c < cCount; c++) {
    const slot = c < slotLen ? clusterToSlot[c] : -1;
    if (slot >= 0 && slot < sectorCount) {
      galArmOffset[c] = slotArmOffset[slot];
      galArmCount[c] = slotArmCount[slot];
      galWinding[c] = slotWinding[slot];
      galSwirlSign[c] = slotSwirlSign[slot];
    } else {
      galArmOffset[c] = hashUnit(c * 59 + 13) * Math.PI * 2;
      galArmCount[c] = 2;
      galWinding[c] = 2.9 + hashUnit(c * 89 + 7) * 1.15;
      galSwirlSign[c] = (c & 1) === 0 ? 1 : -1;
    }
  }

  // Each fine Louvain sub-cluster is assigned a position (rNorm, armIndex, radialSpan) along
  // its parent macro-galaxy's SINGLE global logarithmic spiral.
  const subRNorm = new Float32Array(sCount);
  const subArmIdx = new Uint8Array(sCount);
  const subRadSpan = new Float32Array(sCount);
  const subAngBias = new Float32Array(sCount);
  const subIsCore = new Uint8Array(sCount);
  const subPlaced = new Uint8Array(sCount);

  if (hasSubHierarchy) {
    const subsByMacro: number[][] = Array.from({ length: cCount }, () => []);
    for (let sc = 0; sc < sCount; sc++) {
      const p = subParent[sc];
      if (p >= 0 && p < cCount && subSize[sc] > 0) {
        subsByMacro[p].push(sc);
      }
    }
    for (let c = 0; c < cCount; c++) {
      const list = subsByMacro[c];
      if (list.length === 0) continue;
      list.sort((a, b) => subSize[b] - subSize[a] || a - b);
      const slot = c < slotLen ? clusterToSlot[c] : -1;
      const hasSlot = slot >= 0 && slot < sectorCount;
      const ux = hasSlot ? diskUX[slot] : 1;
      const uy = hasSlot ? diskUY[slot] : 0;
      const uz = hasSlot ? diskUZ[slot] : 0;
      const vx = hasSlot ? diskVX[slot] : 0;
      const vy = hasSlot ? diskVY[slot] : 1;
      const vz = hasSlot ? diskVZ[slot] : 0;
      const K = list.length;
      const arms = galArmCount[c] || 2;

      // Orient the galaxy's primary spiral arm toward its strongest inter-galaxy tidal neighbor
      let galTideU = 0;
      let galTideV = 0;
      for (let rank = 0; rank < K; rank++) {
        const sc = list[rank];
        if (subTideW[sc] > 0) {
          const tx = subTideX[sc];
          const ty = subTideY[sc];
          const tz = is3D ? subTideZ[sc] : 0;
          galTideU += tx * ux + ty * uy + tz * uz;
          galTideV += tx * vx + ty * vy + tz * vz;
        }
      }
      if (galTideU * galTideU + galTideV * galTideV > 1e-4) {
        const tidePhase = Math.atan2(galTideV, galTideU);
        galArmOffset[c] = tidePhase;
        if (hasSlot) slotArmOffset[slot] = tidePhase;
      }

      const cSize = Math.max(1, clusterSizes[c] ?? 1);
      for (let rank = 0; rank < K; rank++) {
        const sc = list[rank];
        const sz = Math.max(1, subSize[sc]);
        const frac = K > 1 ? rank / (K - 1) : 0;
        const sizeShare = Math.sqrt(sz / cSize);
        if (rank === 0) {
          subIsCore[sc] = 1;
          subRNorm[sc] = 0;
          subArmIdx[sc] = 0;
          // Core sub-cluster spans from bright nucleus out into the roots of the arms
          subRadSpan[sc] = Math.max(0.28, Math.min(0.62, 0.24 + sizeShare * 0.55));
          subAngBias[sc] = 0;
        } else {
          subIsCore[sc] = 0;
          // Core-concentrated radial progression along the galaxy's grand spiral arms
          const maxRNorm = Math.min(0.92, 0.36 + 0.10 * (K - 1));
          subRNorm[sc] = 0.12 + maxRNorm * Math.pow(frac, 1.24);
          subArmIdx[sc] = rank % arms;
          // Sub-cluster radial thickness scales gently with its share of the galaxy so knots weave seamlessly
          subRadSpan[sc] = Math.max(0.11, Math.min(0.32, 0.09 + sizeShare * 0.34));
          // Slight deterministic angular offset along the arm width so knots look organic, not robotic beads
          subAngBias[sc] = (hashUnit(sc * 43 + 11) - 0.5) * 0.30;
        }
        subPlaced[sc] = 1;
      }
    }
  }

  const seenInCluster = new Uint32Array(cCount);

  for (let i = 0; i < N; i++) {
    const d = Math.min(distances[i], 15);
    const followers = followerCounts[i];
    nodeWeight[i] = d === 0 ? 5.5 : 1.0 + Math.log10(followers + 1) * 0.58;

    if (i === rootIdx || d === 0) {
      posX[i] = sectorX[0] ?? 0;
      posY[i] = sectorY[0] ?? 0;
      posZ[i] = is3D ? (sectorZ[0] ?? 0) : 0;
      continue;
    }

    const c = clusterIds[i];
    const slot = c < slotLen ? clusterToSlot[c] : -1;
    const hasSlot = slot >= 0 && slot < sectorCount;
    const sc = hasSubHierarchy ? subClusterIds[i] : 0;
    const useSub = hasSubHierarchy && sc < sCount && subPlaced[sc] === 1;

    const cSize = Math.max(1, clusterSizes[c] ?? 1);
    const baseX = hasSlot ? sectorX[slot] : tailAnchorX[c];
    const baseY = hasSlot ? sectorY[slot] : tailAnchorY[c];
    const baseZ = hasSlot ? sectorZ[slot] : tailAnchorZ[c];
    const galaxyR = hasSlot ? slotRadius[slot] : Math.min(22 + Math.sqrt(cSize) * 3.0, 56);
    const localIdx = seenInCluster[c]++;

    // Deterministic per-star random variates (approximate Gaussian via Irwin-Hall sum of 2 uniforms)
    const uR = hashUnit((i + 1) * 2654435761 ^ (c * 97 + 13));
    const g1 =
      hashUnit((i + 1) * 1597334677 ^ 0x517cc1b7) +
      hashUnit((i + 1) * 3812015801 ^ 0x9e3779b9) -
      1.0; // [-1, 1] triangular-Gaussian
    const g2 =
      hashUnit((i + 1) * 2246822519 ^ 0x85ebca6b) +
      hashUnit((i + 1) * 3266489917 ^ 0xc2b2ae35) -
      1.0; // [-1, 1]
    const haloRoll = hashUnit((i + 1) * 668265263 ^ (sc * 31 + 7));

    // High-degree hubs pull inward toward the single luminous galactic nucleus / inner bar
    const degLog = Math.log1p(nodeDegree[i]);
    const hubPull = 1 / (1 + degLog * 0.34);

    const arms = galArmCount[c] || 2;
    const armStep = (Math.PI * 2) / arms;
    const armOffset = galArmOffset[c];
    const winding = galWinding[c] || 3.1;
    const swirlSign = galSwirlSign[c] || 1;

    let rNorm: number;
    let armIndex: number;
    let angBias = 0;

    if (useSub && subIsCore[sc] === 0) {
      // Spiral-arm star-forming nebula: radial band centered at subRNorm[sc], stretched along the galaxy's arm!
      const rawRNorm = subRNorm[sc] + g1 * subRadSpan[sc] * 1.45;
      // Exponential feathery halo tail for the outermost ~18% low-degree leaves
      const tailBoost = haloRoll > 0.82 ? (-Math.log(1 - (haloRoll - 0.82) * 4.8)) * 0.16 : 0;
      rNorm = Math.max(0.03, (rawRNorm + tailBoost) * (0.55 + 0.45 * hubPull));
      armIndex = subArmIdx[sc];
      angBias = subAngBias[sc];
    } else {
      // Dominant core / single-subcluster galaxy: exponential surface brightness from bright nucleus into arms
      const radialScale = useSub ? Math.max(0.42, subRadSpan[sc] * 1.15) : 0.44;
      rNorm = (-Math.log(1 - uR * 0.96)) * radialScale * hubPull;
      armIndex = localIdx % arms;
    }

    const rWorld = galaxyR * rNorm;
    // True logarithmic spiral: theta(r) = armOffset + arm * 2pi/arms + swirlSign * winding * ln(1 + r / rCore)
    const logSpiralAngle = swirlSign * winding * (Math.log1p(rNorm * 4.4) / Math.log1p(4.4));

    // Smoothly blend from an axisymmetric/barred glowing galactic bulge at rNorm -> 0
    // into crisp sweeping spiral arms across the disk, plus ~10% diffuse inter-arm disk stardust.
    const bulgeMix = Math.exp(-rNorm * 5.2);
    const isDiffuseDisk = haloRoll < 0.10;
    const dwarfSoftness = cSize < 450 ? 1.55 : 1.0;
    const armWidth = (0.14 + 0.19 * Math.min(1.4, rNorm)) * dwarfSoftness;

    let theta: number;
    if (isDiffuseDisk) {
      // Soft inter-arm disk & outer halo stardust so arms glow inside a continuous galactic disk
      theta = armOffset + hashUnit((i + 1) * 1103515245 ^ 0x27d4eb2f) * Math.PI * 2;
    } else if (bulgeMix > 0.56) {
      // Luminous central bulge with subtle galactic bar alignment along armOffset
      const bulgeAngle = goldenAngle * localIdx + c * 1.7;
      const barPull = (1 - bulgeMix) * 0.65;
      const targetBar = armOffset + (armIndex % 2) * Math.PI;
      const diff = Math.atan2(Math.sin(targetBar - bulgeAngle), Math.cos(targetBar - bulgeAngle));
      theta = bulgeAngle + diff * barPull;
    } else {
      theta = armOffset + armIndex * armStep + logSpiralAngle + angBias * 0.55 + g2 * armWidth * Math.PI * 0.52;
    }

    const lx = Math.cos(theta) * rWorld;
    const ly = Math.sin(theta) * rWorld;

    if (is3D) {
      const ux = hasSlot ? diskUX[slot] : 1;
      const uy = hasSlot ? diskUY[slot] : 0;
      const uz = hasSlot ? diskUZ[slot] : 0;
      const vx = hasSlot ? diskVX[slot] : 0;
      const vy = hasSlot ? diskVY[slot] : 1;
      const vz = hasSlot ? diskVZ[slot] : 0;
      const nx = hasSlot ? diskNX[slot] : 0;
      const ny = hasSlot ? diskNY[slot] : 0;
      const nz = hasSlot ? diskNZ[slot] : 1;
      // Thick glowing 3D central galactic bulge tapering smoothly into a crisp inclined spiral disk
      const zScale = 0.08 + 0.30 * Math.exp(-rNorm * 2.6);
      const lz = (hashUnit(i * 193 + cSize * 7 + 5) * 2 - 1) * Math.max(rWorld, galaxyR * 0.14) * zScale;
      posX[i] = baseX + ux * lx + vx * ly + nx * lz;
      posY[i] = baseY + uy * lx + vy * ly + ny * lz;
      posZ[i] = baseZ + uz * lx + vz * ly + nz * lz;
    } else {
      posX[i] = baseX + lx;
      posY[i] = baseY + ly;
      posZ[i] = 0;
    }
  }

  rebuildSlotMembership();

  velX.fill(0);
  velY.fill(0);
  velZ.fill(0);
}

/**
 * Spontaneous, topology-driven cosmic layouts ("nebula", "natural"):
 * - Never stamps clusters onto parametric spiral curves.
 * - Solves real intra-cluster sub-community topology + cross-cluster tidal vectors in O(E + M*K^2).
 * - Seeds monolithic large clusters around their real top hubs and runs fast O(E) backbone relaxation
 *   so internal constellations, binary cores, and nebular ridges emerge directly from follow edges.
 */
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
  const isNebula = layoutAlgorithm === "nebula";
  const isNatural = layoutAlgorithm === "natural";

  ensureSubCentroidBuffers(sCount);
  subActiveMask.fill(0, 0, sCount);
  slotMorphology.fill(0, 0, majorClusterCount);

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
  const slotTideX = new Float64Array(sectorCount);
  const slotTideY = new Float64Array(sectorCount);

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

  // Single O(E) pass: collect per-node cross-cluster bridge affinities, leaf parents,
  // sub-cluster tidal vectors, and real intra-cluster inter-subcluster edge weights.
  for (let e = 0; e < edgeCount; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    if (u >= N || v >= N || u === v) continue;
    const w = (edgeFlags[e] & 1) ? 2.5 : 1.0;
    if (nodeDegree[u] === 1 && leafParent[u] === -1) leafParent[u] = v;
    if (nodeDegree[v] === 1 && leafParent[v] === -1) leafParent[v] = u;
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
        slotTideX[su] += (sectorX[sv] - sectorX[su]) * w;
        slotTideY[su] += (sectorY[sv] - sectorY[su]) * w;
        slotTideX[sv] += (sectorX[su] - sectorX[sv]) * w;
        slotTideY[sv] += (sectorY[su] - sectorY[sv]) * w;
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
    let sigSubs = 0;
    const sigThresh = Math.max(14, cSize * 0.032);
    for (let k = 0; k < list.length; k++) {
      if (subSize[list[k]] >= sigThresh) sigSubs++;
    }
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
      if (hasSlot) {
        slotMorphology[slot] = cSize >= 650 ? 2 : 0;
      }
      continue;
    }

    const lx = new Float64Array(K);
    const ly = new Float64Array(K);
    const lz = new Float64Array(K);
    const lvx = new Float64Array(K);
    const lvy = new Float64Array(K);
    const lvz = new Float64Array(K);
    const lr = new Float64Array(K);
    const scToLocal = new Map<number, number>();

    for (let k = 0; k < K; k++) {
      const sc = list[k];
      scToLocal.set(sc, k);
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
    const minSepMult = isNebula ? 0.94 : isNatural ? 1.08 : 0.92;
    const maxLocalR = galaxyR * (isNebula ? 1.12 : isNatural ? 1.12 : 0.86);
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
          const tidePull = 0.036 * stepA;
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

    // Mass-center solved sub-clusters & compute real elongation for Hubble classification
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
    let covXX = 0;
    let covYY = 0;
    let covXY = 0;
    for (let k = 0; k < K; k++) {
      lx[k] -= mx;
      ly[k] -= my;
      lz[k] -= mz;
      const ext = Math.hypot(lx[k], ly[k], is3D ? lz[k] : 0) + lr[k] * 0.5;
      if (ext > maxExt) maxExt = ext;
      const m = subSize[list[k]];
      covXX += lx[k] * lx[k] * m;
      covYY += ly[k] * ly[k] * m;
      covXY += lx[k] * ly[k] * m;
    }
    const maxClampMult = isNebula ? 1.38 : isNatural ? 1.32 : 1.12;
    const clampScale = maxExt > galaxyR * maxClampMult ? (galaxyR * maxClampMult) / maxExt : 1.0;

    for (let k = 0; k < K; k++) {
      const sc = list[k];
      subOffX[sc] = lx[k] * clampScale;
      subOffY[sc] = ly[k] * clampScale;
      subOffZ[sc] = is3D ? lz[k] * clampScale : 0;
      subSpread[sc] = Math.max(12, lr[k] * clampScale * (isNebula ? 1.18 : 1.08));
      subPlaced[sc] = 1;
      if (hasSlot && subSize[sc] >= 12) {
        subActiveMask[sc] = 1;
      }
    }
    // Fold any tiny tail sub-clusters beyond MAX_SOLVED_SUBS smoothly onto the outer organic halo
    for (let k = K; k < list.length; k++) {
      const sc = list[k];
      const ang = goldenAngle * k + c * 2.13;
      const r = galaxyR * (0.62 + 0.34 * hashUnit(sc * 41 + 9));
      subOffX[sc] = Math.cos(ang) * r;
      subOffY[sc] = Math.sin(ang) * r;
      subOffZ[sc] = is3D ? (hashUnit(sc * 67 + 3) * 2 - 1) * r * 0.65 : 0;
      subSpread[sc] = Math.max(10, galaxyR * 0.16);
      subPlaced[sc] = 1;
    }

    // Data-driven Hubble morphology classification for "natural" mode:
    // 0 = smooth luminous elliptical/globular, 1 = multi-core irregular nebula/merger,
    // 2 = large asymmetric core + orbiting sub-cliques -> organic flocculent Keplerian shear.
    if (hasSlot) {
      const tr = covXX + covYY;
      const det = Math.max(0, covXX * covYY - covXY * covXY);
      const disc = Math.sqrt(Math.max(0, tr * tr * 0.25 - det));
      const lam1 = tr * 0.5 + disc;
      const lam2 = Math.max(1e-6, tr * 0.5 - disc);
      const elongation = Math.sqrt(lam1 / lam2);

      if (cSize < 450 || (sigSubs <= 1 && topShare > 0.72)) {
        slotMorphology[slot] = 0; // Compact elliptical / globular cluster
      } else if (sigSubs >= 4 && topShare < 0.42 && elongation > 1.38) {
        slotMorphology[slot] = 1; // Multi-core irregular nebula / merging galaxy
      } else if (cSize >= 450 && topShare <= 0.88) {
        slotMorphology[slot] = 2; // Large cohesive core + sub-cliques -> organic flocculent shear
      } else {
        slotMorphology[slot] = 0;
      }
    }
  }

  // 2. For large monolithic clusters, find top-8 real local hubs so backbone relaxation + velvety
  //    leaf clouds spontaneously unfold real internal stellar associations (zero flat round blobs).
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

  // 3. Initial velvety Plummer / King placement around solved sub-clusters (NO spiral stencil!)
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
    const morph = hasSlot && isNatural ? slotMorphology[slot] : -1;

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
    } else if (morph === 0) {
      // Natural Elliptical / Globular: silky anisotropic oval aligned along real tidal axis
      const rLocal = galaxyR * (-Math.log(1 - uR * 0.94)) * 0.36 * hubPull;
      const tideAng = hasSlot ? Math.atan2(slotTideY[slot], slotTideX[slot]) : c * 1.1;
      const aspect = 1.20 + hashUnit(c * 73 + 5) * 0.38;
      const ex = Math.cos(uAng) * rLocal * aspect;
      const ey = Math.sin(uAng) * rLocal / aspect;
      const cosT = Math.cos(tideAng);
      const sinT = Math.sin(tideAng);
      px = baseX + ex * cosT - ey * sinT;
      py = baseY + ex * sinT + ey * cosT;
      pz = is3D ? baseZ + uZ * rLocal * 0.85 : 0;
    } else {
      // Exponential King-like star-cluster profile: dense luminous core + velvety misty outer dust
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

  // 4. Fast O(E) backbone-only edge relaxation (3 gentle sweeps, ONLY moving degree >= 2 nodes):
  //    Pulls multi-connection hubs and bridges into real topological skeletons WITHOUT collapsing
  //    degree-1 leaves onto zero-width radial hairs/spikes!
  const accX = new Float32Array(N);
  const accY = new Float32Array(N);
  const accZ = new Float32Array(N);
  const accW = new Float32Array(N);
  const sweeps = 3;
  const crossRelaxW = isNebula ? 0.08 : 0.16;
  const sameSubRelaxW = isNebula ? 1.40 : 1.30;
  const relaxBlend = 0.38;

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

      const wu = w * (1 + Math.log1p(nodeDegree[v]) * 0.16);
      const wv = w * (1 + Math.log1p(nodeDegree[u]) * 0.16);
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

  // 4b. Place degree-1 leaves in velvety 2D/3D star-clouds around their actual relaxed hub neighbor
  //     (instead of collapsing onto the hub and shooting out into radial firework spikes!).
  for (let i = 0; i < N; i++) {
    if (i === rootIdx || nodeDegree[i] !== 1) continue;
    const p = leafParent[i];
    if (p < 0 || p >= N || p === rootIdx) continue;
    const c = clusterIds[i];
    if (clusterIds[p] !== c) continue;
    const slot = c < slotLen ? clusterToSlot[c] : -1;
    const hasSlot = slot >= 0 && slot < sectorCount;
    if (hasSlot && isNatural && slotMorphology[slot] === 0) continue; // keep ellipticals silky & smooth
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
    const rCloud = cloudR * (-Math.log(1 - uR * 0.95)) * 0.48;
    // Blend 50% around actual followed hub + 50% around sub-cluster center so clouds feel velvety
    // and continuous (eliminating polka-dot hub rings and hard circular boundaries).
    const bx = posX[p] * 0.50 + anchorX[i] * 0.50;
    const by = posY[p] * 0.50 + anchorY[i] * 0.50;
    const bz = is3D ? posZ[p] * 0.50 + anchorZ[i] * 0.50 : 0;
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

  // 5. Post-relaxation sculpting:
  //    - Restore isotropic RMS scale so cores don't shrink.
  //    - For Nebulae (and Natural irregulars): subtle smooth billowing spatial cloud flow so clouds
  //      have authentic gaseous pillars & bays instead of uniform circles.
  //    - For Natural flocculent galaxies (morph === 2): real physical Keplerian differential rotation
  //      applied to the organic asymmetric sub-cluster cloud -> patchy wispy arms without spiral stencils!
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
    const targetFrac = isNebula ? 0.68 : 0.62;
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

        const rx = posX[i] - sumX[s];
        const ry = posY[i] - sumY[s];
        const rz = is3D ? posZ[i] - sumZ[s] : 0;
        const galR = Math.max(28, slotRadius[s]);
        const morph = isNatural ? slotMorphology[s] : -1;

        if (morph === 1) {
          // Subtle organic curl only for Natural irregulars; Nebulae stays 100% pure topology (zero wave warp).
          const nx = rx / galR;
          const ny = ry / galR;
          const p1 = s * 1.91 + 0.7;
          const p2 = s * 2.73 + 1.4;
          const curlX =
            Math.sin(ny * 2.35 + p1) * 0.65 + Math.cos(ny * 4.4 - nx * 1.9 + p2) * 0.35;
          const curlY =
            Math.cos(nx * 2.35 + p2) * 0.65 - Math.sin(nx * 4.4 + ny * 1.9 + p1) * 0.35;
          const rFade = Math.min(1, Math.hypot(nx, ny) * 0.9);
          const amp = galR * 0.14 * rFade;
          posX[i] += curlX * amp;
          posY[i] += curlY * amp;
          if (is3D) {
            const nz = rz / galR;
            posZ[i] += Math.sin(nx * 2.2 - ny * 2.1 + nz * 1.7 + p1) * amp * 0.7;
          }
        } else if (morph === 2) {
          // Natural Flocculent Galaxy: physical differential Keplerian rotation of the organic
          // asymmetric sub-cluster cloud -> patchy irregular multi-strand arms (zero 2-arm stencil!).
          const ux = diskUX[s];
          const uy = diskUY[s];
          const uz = diskUZ[s];
          const vxDir = diskVX[s];
          const vyDir = diskVY[s];
          const vzDir = diskVZ[s];
          const lu = rx * ux + ry * uy + rz * uz;
          const lv = rx * vxDir + ry * vyDir + rz * vzDir;
          const rPlane = Math.hypot(lu, lv);
          if (rPlane > 2) {
            const rNorm = rPlane / galR;
            const swirlSign = slotSwirlSign[s] || 1;
            const dTheta = swirlSign * 2.45 * (1 / (0.36 + rNorm) - 1 / 1.36);
            const cosD = Math.cos(dTheta);
            const sinD = Math.sin(dTheta);
            const nlu = lu * cosD - lv * sinD;
            const nlv = lu * sinD + lv * cosD;
            const dU = nlu - lu;
            const dV = nlv - lv;
            posX[i] += ux * dU + vxDir * dV;
            posY[i] += uy * dU + vyDir * dV;
            if (is3D) {
              posZ[i] += uz * dU + vzDir * dV;
            }
          }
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
    // Adaptive per-galaxy CIC Particle-Mesh repulsion:
    // - Eliminates giant-galaxy tidal shockwaves that squash neighbors into curved arcs/stripes.
    // - Gives every 2D and 3D galaxy (giant or dwarf) scale-invariant internal resolution so
    //   all outer galaxies bloom with resolved star-forming knots, arms, and feathery halos.
    repX.fill(0);
    repY.fill(0);
    if (is3D) repZ.fill(0);
    const targetRepF =
      layoutAlgorithm === "spiral" ? (is3D ? 5.6 : 4.2) : is3D ? 3.4 : 2.35;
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

  // Use O(N) Particle-Mesh grid repulsion for large graphs (N > 8,000) and exact Barnes-Hut below.
  // Keep global tidal repulsion modest so giant galaxies don't squash smaller neighbors into shockwave arcs;
  // per-galaxy internal pressure & differential rotation shape each galaxy's lush disk and arms.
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

  const isNebula = layoutAlgorithm === "nebula";
  const isNatural = layoutAlgorithm === "natural";
  const isOrganic = layoutAlgorithm !== "spiral";

  for (let i = 0; i < N; i++) {
    if (pinnedMask !== null && pinnedMask[i] === 1) continue;
    velX[i] += repX[i] * alpha;
    velY[i] += repY[i] * alpha;
    if (is3D) velZ[i] += repZ[i] * alpha;
  }

  // ForceAtlas2 LinLog edge attraction with asymmetric hub dissuasion:
  // - Logarithmic attraction (`log(1 + d)`) collapses dense cores into glowing galactic nuclei
  //   while letting low-degree outer leaves feather softly into wispy halos and tidal filaments.
  // - Intra-subcluster edges hold star-forming knots tight; intra-galaxy edges weave arms/bars;
  //   inter-galaxy bridge edges tug facing tidal streams without collapsing distinct galaxies.
  const edgeCount = edges.length >>> 1;
  const linLogK = (N > 3000 ? 1.25 : 1.75) * alpha;
  const hasSubs = subClusterIds.length === N && subClusterCount > 1;
  const sameSubMut = isNebula ? 1.38 : isNatural ? 1.28 : 1.24;
  const sameSubDir = isNebula ? 0.96 : isNatural ? 0.88 : 0.90;
  const sameClusMut = isNebula ? 0.84 : isNatural ? 0.96 : 1.16;
  const sameClusDir = isNebula ? 0.56 : isNatural ? 0.64 : 0.84;
  const crossMut = isNatural ? 0.20 : 0.14;
  const crossDir = isNatural ? 0.10 : 0.07;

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
    const isMutual = (edgeFlags[e] & 1) !== 0;
    const isRootEdge = u === rootIdx || v === rootIdx;
    const sameCluster = clusterIds[u] === clusterIds[v];
    const sameSub = hasSubs && sameCluster && subClusterIds[u] === subClusterIds[v];

    if (isOrganic && isRootEdge && sameCluster && (!hasSubs || sameSub)) {
      const other = u === rootIdx ? v : u;
      const rw = isMutual ? 2.5 : 1.0;
      rootNbX += posX[other] * rw;
      rootNbY += posY[other] * rw;
      if (is3D) rootNbZ += posZ[other] * rw;
      rootNbW += rw;
    }

    let mult: number;
    if (isRootEdge) {
      if (sameSub) {
        mult = isMutual ? 1.15 : 0.78;
      } else if (sameCluster) {
        mult = isMutual ? 0.72 : 0.48;
      } else {
        mult = isMutual ? crossMut : crossDir;
      }
    } else if (sameSub) {
      // Sub-communities stay softly cohesive as star-forming nebulae / stellar nurseries
      mult = isMutual ? sameSubMut : sameSubDir;
    } else if (sameCluster) {
      // Intra-galaxy edges weave the entire macro-cluster into one continuous galaxy/nebula
      mult = isMutual ? sameClusMut : sameClusDir;
    } else {
      mult = isMutual ? crossMut : crossDir;
    }

    const pull = (Math.log1p(dist * 0.085) / dist) * linLogK * mult;
    const baseFx = dx * pull;
    const baseFy = dy * pull;
    const baseFz = dz * pull;

    if (!uPinned) {
      // In non-spiral organic modes, soften single-edge pull on degree-1 leaves so they float as
      // velvety star clouds around their hubs instead of snapping into radial firework spikes.
      const leafSoftU = isOrganic
        ? nodeDegree[u] <= 1
          ? 0.22
          : nodeDegree[u] === 2
            ? 0.58
            : 1.0
        : 1.0;
      const wu = nodeInvDegPow[u] * leafSoftU;
      velX[u] += baseFx * wu;
      velY[u] += baseFy * wu;
      if (is3D) velZ[u] += baseFz * wu;
    }
    if (!vPinned) {
      const leafSoftV = isOrganic
        ? nodeDegree[v] <= 1
          ? 0.22
          : nodeDegree[v] === 2
            ? 0.58
            : 1.0
        : 1.0;
      const wv = nodeInvDegPow[v] * leafSoftV;
      velX[v] -= baseFx * wv;
      velY[v] -= baseFy * wv;
      if (is3D) velZ[v] -= baseFz * wv;
    }
  }

  // Compute live centroids of tracked clusters (slot 0 = root's community) and gentle inter-cluster separation
  const M = majorClusterCount;
  const useLiveSubCentroids =
    layoutAlgorithm !== "spiral" && hasSubs && subClusterCount <= subCentroidCap;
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
    const sepK = (isNebula ? 0.050 : isNatural ? 0.048 : 0.056) * alpha;
    const sepMult = isNebula ? 1.46 : isNatural ? 1.42 : 1.50;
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

  // Ultra-light global centering + per-galaxy equilibrium (tapering 1/r halo gravity +
  // Lin-Shu spiral density wave potential + subtle Keplerian differential swirl in each galaxy's disk plane).
  const centerK = 0.0011 * alpha;
  const gravK = (is3D ? 0.017 : 0.015) * alpha;
  const waveBaseAccel = (is3D ? 4.5 : 7.0) * alpha;
  const swirlK = 0.90 * alpha * alpha;
  const diskFlatBase = 0.072 * alpha;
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
      if (isOrganic) {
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
      } else if (M > 0 && cCnt[0] > 0) {
        posX[i] += (cSumX[0] - posX[i]) * 0.14;
        posY[i] += (cSumY[0] - posY[i]) * 0.14;
        posZ[i] = is3D ? posZ[i] + (cSumZ[0] - posZ[i]) * 0.14 : 0;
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
      const hubCoreBoost = 1 + 1.05 * (1 - nodeInvDegPow[i]);

      if (layoutAlgorithm === "spiral") {
        const ux = diskUX[s];
        const uy = diskUY[s];
        const uz = diskUZ[s];
        const vxDir = diskVX[s];
        const vyDir = diskVY[s];
        const vzDir = diskVZ[s];

        // Local coordinates in this galaxy's equatorial disk plane (u, v)
        const lu = rx * ux + ry * uy + rz * uz;
        const lv = rx * vxDir + ry * vyDir + rz * vzDir;
        const rPlane = Math.sqrt(lu * lu + lv * lv + 64);

        // 1. Lin-Shu spiral density wave potential in this galaxy's equatorial disk plane:
        //    preserves crisp dark inter-arm dust lanes & sweeping tapered spiral arm tips against isotropic repulsion,
        //    while letting the central bulge stay glowing & round and dwarf clusters stay soft & irregular.
        const galR = Math.max(28, slotRadius[s]);
        const rNorm = rPlane / galR;
        const rNormSq = rNorm * rNorm;
        const armEnv = (rNormSq / (rNormSq + 0.07)) * Math.exp(-rNorm * 0.42);
        const arms = slotArmCount[s] || 2;
        const swirlSign = slotSwirlSign[s] || 1;
        const winding = slotWinding[s] || 3.2;
        const theta = Math.atan2(lv, lu);
        const armTheta =
          slotArmOffset[s] + swirlSign * winding * (Math.log1p(rNorm * 4.4) / Math.log1p(4.4));
        const wavePhase = arms * (theta - armTheta);
        const sizeScale = Math.pow(galR / 140, 0.55);
        const megaBoost = 1 + 0.42 * Math.min(1, (slotSize[s] || 0) / 25_000);
        const spiralStrength =
          (0.42 + 0.58 * Math.min(1, (slotSize[s] || 100) / 850)) * sizeScale * megaBoost;
        // Leave ~14% of stars with lighter wave lock so galaxies keep a soft misty halo & inter-arm stardust
        const haloSoft = (i & 7) === 0 ? 0.28 : 1.0;

        // Tapering 1/r outer halo gravity modulated gently by the spiral density wave:
        // spiral arm crests extend farther into feathery trailing tails while inter-arm lanes pull in slightly.
        const waveRadMod = 1 - Math.min(0.55, 0.44 * armEnv * spiralStrength) * haloSoft * Math.cos(wavePhase);
        const gPull = (gravK * hubCoreBoost * waveRadMod * coreScale) / (rC + coreScale * 0.65);

        ax += -rx * gPull + cPushX[s];
        ay += -ry * gPull + cPushY[s];
        if (is3D) az += -rz * gPull + cPushZ[s];

        // 2. Tangential Lin-Shu spiral restoring force + gentle Keplerian differential swirl
        if (rPlane > 8) {
          const waveTang =
            (-waveBaseAccel * armEnv * spiralStrength * haloSoft * Math.sin(wavePhase)) / rPlane;
          const swirlTang =
            swirlK > 0.002
              ? (swirlSign * swirlK * coreScale) / (rPlane * (rPlane + coreScale * 0.55))
              : 0;
          const tMag = waveTang + swirlTang;
          const tu = -lv * tMag;
          const tv = lu * tMag;
          ax += ux * tu + vxDir * tv;
          ay += uy * tu + vyDir * tv;
          if (is3D) az += uz * tu + vzDir * tv;
        }

        if (is3D) {
          // 4. Pull gently toward this galaxy's tilted equatorial disk outside the 3D central bulge
          const nx = diskNX[s];
          const ny = diskNY[s];
          const nz = diskNZ[s];
          const dotN = -(rx * nx + ry * ny + rz * nz);
          const bulgeFactor = rC / (rC + coreScale * 0.55);
          const planePull = dotN * diskFlatBase * bulgeFactor;
          ax += nx * planePull;
          ay += ny * planePull;
          az += nz * planePull;
        }
      } else if (isNebula) {
        // Nebulae: strong hub-vs-leaf density gradient (coreGrad 0.38..2.28) with lower CIC repulsion
        // produces glowing dense star-forming nurseries that feather smoothly into dark space with
        // ZERO hard circular bubble edge, while live sub-clusters preserve irregular cloud shapes.
        const coreGrad = 0.38 + 1.90 * (1 - nodeInvDegPow[i]);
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
      } else {
        // Natural (Hubble diversity): morphology driven by real cluster stats (0=elliptical, 1=irregular, 2=flocculent shear)
        // Uses feathery hub-vs-leaf coreGrad so outer halos dissolve naturally into deep space (no hard disk rim!).
        const morph = slotMorphology[s];
        const coreGrad = 0.38 + 1.95 * (1 - nodeInvDegPow[i]);
        const baseG = morph === 0 ? 0.0175 : morph === 1 ? 0.0055 : 0.0120;
        const gPull = (baseG * alpha * coreGrad * coreScale) / (rC + coreScale * (morph === 0 ? 0.54 : morph === 1 ? 0.85 : 0.68));
        ax += -rx * gPull + cPushX[s];
        ay += -ry * gPull + cPushY[s];
        if (is3D) az += -rz * gPull + cPushZ[s];

        if (morph !== 0 && useLiveSubCentroids) {
          const sc = subClusterIds[i];
          if (sc < subClusterCount && subActiveMask[sc] === 1 && subCnt[sc] >= 8) {
            const sdx = x - subSumX[sc];
            const sdy = y - subSumY[sc];
            const sdz = is3D ? z - subSumZ[sc] : 0;
            const sR = Math.sqrt(sdx * sdx + sdy * sdy + sdz * sdz + 144);
            const subScale = coreScale * 0.48;
            const subK = morph === 1 ? 0.0155 : 0.0070;
            const sPull = (subK * alpha * coreGrad * subScale) / (sR + subScale * 0.64);
            ax += -sdx * sPull;
            ay += -sdy * sPull;
            if (is3D) az += -sdz * sPull;
          }
        }

        // Flocculent galaxies (morph === 2): gentle transient early-cooling Keplerian differential shear ONLY
        // (zero sin(wavePhase) spiral stencil; real sub-cliques shear organically into wispy asymmetric arms).
        if (morph === 2) {
          const ux = diskUX[s];
          const uy = diskUY[s];
          const uz = diskUZ[s];
          const vxDir = diskVX[s];
          const vyDir = diskVY[s];
          const vzDir = diskVZ[s];
          const lu = rx * ux + ry * uy + rz * uz;
          const lv = rx * vxDir + ry * vyDir + rz * vzDir;
          const rPlane = Math.sqrt(lu * lu + lv * lv + 64);
          if (alpha > 0.24 && rPlane > 8) {
            const shearEnv = (alpha - 0.24) / 0.76;
            const swirlSign = slotSwirlSign[s] || 1;
            const shearMag =
              (swirlSign * 5.0 * shearEnv * alpha * coreScale) / (rPlane * (rPlane + coreScale * 0.36));
            const tu = -lv * shearMag;
            const tv = lu * shearMag;
            ax += ux * tu + vxDir * tv;
            ay += uy * tu + vyDir * tv;
            if (is3D) az += uz * tu + vzDir * tv;
          }
          if (is3D) {
            const nx = diskNX[s];
            const ny = diskNY[s];
            const nz = diskNZ[s];
            const dotN = -(rx * nx + ry * ny + rz * nz);
            const bulgeFactor = rC / (rC + coreScale * 0.65);
            const planePull = dotN * (0.048 * alpha) * bulgeFactor;
            ax += nx * planePull;
            ay += ny * planePull;
            az += nz * planePull;
          }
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
        ? 0.895
        : N > 40_000
          ? 0.922
          : N > 15_000
            ? 0.948
            : N > 5_000
              ? 0.964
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

function runFreshLayout(msg: {
  runId: number;
  nodeCount: number;
  rootIndex: number;
  is3D: boolean;
  maxClusters?: number;
  layoutAlgorithm?: GraphLayoutAlgorithm;
  distances: Uint8Array;
  followerCounts: Uint32Array;
  edges: Uint32Array;
  edgeFlags: Uint8Array;
}): void {
  clearLoop();
  pinnedMask = null;
  runId = msg.runId;
  N = msg.nodeCount;
  rootIdx = msg.rootIndex;
  is3D = msg.is3D;
  if (typeof msg.maxClusters === "number") {
    maxClustersLimit = msg.maxClusters;
  }
  if (msg.layoutAlgorithm) {
    layoutAlgorithm = msg.layoutAlgorithm;
  }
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
  tickCount = 0;
  gridPhase = 0;
  nodeWeight = new Float32Array(N);

  // Run Louvain community detection before seeding organic layout positions
  emitLayoutProgress("Finding communities", 0.02, true);
  const comm = detectCommunities(N, edges, edgeFlags, rootIdx, 1.12, maxClustersLimit, (p) => {
    emitLayoutProgress("Finding communities", 0.02 + p * 0.4);
  });
  clusterIds = comm.clusterIds;
  clusterCount = comm.clusterCount;
  subClusterIds = comm.subClusterIds;
  subClusterCount = comm.subClusterCount;

  const clusterIdsOut = clusterIds.slice();
  const clusterSizesOut = comm.clusterSizes.slice();
  const rootClusterIdsOut = comm.rootClusterIds.slice();
  const rootClusterSharesOut = comm.rootClusterShares.slice();
  const clusterMsg: LayoutWorkerOut = {
    type: "clusters",
    runId,
    clusterIds: clusterIdsOut,
    clusterCount,
    clusterSizes: clusterSizesOut,
    rootClusterIds: rootClusterIdsOut,
    rootClusterShares: rootClusterSharesOut,
  };
  self.postMessage(clusterMsg, [
    clusterIdsOut.buffer,
    clusterSizesOut.buffer,
    rootClusterIdsOut.buffer,
    rootClusterSharesOut.buffer,
  ]);

  lastDistances = msg.distances;
  lastFollowerCounts = msg.followerCounts;
  lastClusterSizes = comm.clusterSizes;
  lastRootShareIds = comm.rootClusterIds;
  lastRootShares = comm.rootClusterShares;

  emitLayoutProgress("Arranging clusters", 0.45, true);
  const tLayoutStart = performance.now();
  initializeClusterPositions(
    msg.distances,
    msg.followerCounts,
    comm.clusterSizes,
    comm.rootClusterIds,
    comm.rootClusterShares
  );
  emitLayoutProgress("Settling layout", 0.56, true);
  alpha = 1.0;
  lastEmitMs = 0;
  if (N > PRESETTLE_NODE_THRESHOLD) {
    // Large graphs: pre-settle offscreen inside the worker using O(N) grid repulsion
    // (~60ms at 25k, ~220ms at 100k, ~500ms at 370k) and deliver one clean settled frame with zero choppy stepping.
    preSettleTicks(N > 150_000 ? 32 : N > 40_000 ? 55 : 65, 0.01, (done, total) => {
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
      if (msg.layoutAlgorithm) {
        layoutAlgorithm = msg.layoutAlgorithm;
      }
      edges = msg.edges;
      edgeFlags = msg.edgeFlags;
      clusterIds = msg.clusterIds;
      clusterCount = msg.clusterCount;
      subClusterIds = new Uint32Array(msg.clusterIds);
      subClusterCount = msg.clusterCount;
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
      nodeDegree = new Uint32Array(N);
      nodeInvDegPow = new Float32Array(N);
      tickCount = 0;
      gridPhase = 0;

      for (let i = 0; i < N; i++) {
        posX[i] = msg.seedPositions[i * 3];
        posY[i] = msg.seedPositions[i * 3 + 1];
        posZ[i] = msg.seedPositions[i * 3 + 2];
        const d = Math.min(msg.distances[i], 15);
        nodeWeight[i] = d === 0 ? 5.5 : 1.0 + Math.log10(msg.followerCounts[i] + 1) * 0.58;
      }

      const edgeCount = edges.length >>> 1;
      for (let e = 0; e < edgeCount; e++) {
        nodeDegree[edges[e * 2]]++;
        nodeDegree[edges[e * 2 + 1]]++;
      }
      for (let i = 0; i < N; i++) {
        nodeInvDegPow[i] = 1 / Math.pow(nodeDegree[i] + 1, 0.62);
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
    case "setMaxClusters": {
      const nextCap = Math.max(0, Math.floor(msg.maxClusters || 0));
      if (nextCap === maxClustersLimit) break;
      maxClustersLimit = nextCap;
      if (N <= 1 || lastDistances.length !== N || lastFollowerCounts.length !== N) break;
      runFreshLayout({
        runId,
        nodeCount: N,
        rootIndex: rootIdx,
        is3D,
        maxClusters: maxClustersLimit,
        layoutAlgorithm,
        distances: lastDistances,
        followerCounts: lastFollowerCounts,
        edges,
        edgeFlags,
      });
      break;
    }
    case "setLayoutAlgorithm": {
      if (layoutAlgorithm === msg.layoutAlgorithm) break;
      layoutAlgorithm = msg.layoutAlgorithm;
      pinnedMask = null;
      if (N === 0) break;
      clearLoop();
      tickCount = 0;
      gridPhase = 0;
      const tStart = performance.now();
      if (
        N > 1 &&
        lastClusterSizes.length > 0 &&
        lastDistances.length === N &&
        lastFollowerCounts.length === N
      ) {
        initializeClusterPositions(
          lastDistances,
          lastFollowerCounts,
          lastClusterSizes,
          lastRootShareIds,
          lastRootShares
        );
      }
      if (N > PRESETTLE_NODE_THRESHOLD) {
        alpha = 1.0;
        preSettleTicks(N > 150_000 ? 32 : N > 40_000 ? 55 : 65, 0.01);
        alpha = 0;
        emitPositions(true, performance.now() - tStart);
      } else {
        alpha = 1.0;
        if (N > 1) preSettleTicks(10, 0.02);
        emitPositions(N <= 1 || alpha <= 0.006, performance.now() - tStart);
        if (!paused && N > 1 && alpha > 0.006) {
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
      if (N > 1 && lastClusterSizes.length > 0 && lastDistances.length === N && lastFollowerCounts.length === N) {
        // Re-solve organic cluster positions natively in 3D or 2D so toggling dimensions produces
        // a true organic 3D/2D network rather than artificial Z bands.
        initializeClusterPositions(
          lastDistances,
          lastFollowerCounts,
          lastClusterSizes,
          lastRootShareIds,
          lastRootShares
        );
      }
      if (N > PRESETTLE_NODE_THRESHOLD) {
        alpha = 0.75;
        preSettleTicks(N > 150_000 ? 28 : 42, 0.012);
        alpha = 0;
        emitPositions(true);
      } else {
        alpha = Math.max(alpha, 0.75);
        if (!paused && N > 1) loop();
        else emitPositions(true);
      }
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
    case "stop": {
      clearLoop();
      N = 0;
      break;
    }
  }
};
