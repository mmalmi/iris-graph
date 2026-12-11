import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SocialGraph, toBinary } from "nostr-social-graph";
import { CompactSocialGraph, DEFAULT_PPR_MIN_RANK_RATIO } from "../src/worker/compactGraph";
import { FastProfileStore } from "../src/worker/profileIndex";
import { detectCommunities } from "../src/graph/community";
import {
  DEFAULT_SPOTLIGHT_FILTER,
  resolveInitialSpotlightFilter,
  selectSpotlightConnections,
} from "../src/graph/spotlightFilter";
import { coolName, formatDisplayName } from "../src/utils/coolName";
import { classifyEventCategory, extractEventActors } from "../src/utils/liveActivityStream";

const tsRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_ROOT = "4523be58d395b1b196a9b8c82b038b6895cb02b683d0c253a955068dba1facd0";

describe("CompactSocialGraph CSR engine", () => {
  it("matches SocialGraph exactly on mobile v4 and expanded v5 snapshots", async () => {
    const mobileBytes = new Uint8Array(fs.readFileSync(path.join(tsRoot, "node_modules/nostr-social-graph/data/socialGraph.bin")));
    const refMobile = await SocialGraph.fromBinary(DEFAULT_ROOT, mobileBytes);
    const compactMobile = CompactSocialGraph.fromBinary(DEFAULT_ROOT, mobileBytes);

    expect(compactMobile.size().users).toBe(refMobile.size().users);
    expect(compactMobile.size().follows).toBe(refMobile.size().follows);
    expect(compactMobile.size().mutes).toBe(refMobile.size().mutes);
    expect(compactMobile.size().sizeByDistance).toEqual(refMobile.size().sizeByDistance);

    // Spot-check follows, followers, and followedByFriendsCount across direct follows
    const rootFollows = Array.from(refMobile.getFollowedByUser(DEFAULT_ROOT)).slice(0, 25);
    for (const target of rootFollows) {
      const tid = compactMobile.idOf(target);
      expect(compactMobile.isFollowing(DEFAULT_ROOT, target)).toBe(true);
      expect(compactMobile.getFollowDistance(target)).toBe(1);
      expect(compactMobile.followerCountById(tid)).toBe(refMobile.followerCount(target));
      expect(compactMobile.followedByFriendsCountById(tid)).toBe(refMobile.followedByFriendsCount(target));
    }

    // Check v5 expanded snapshot (> iris-social's 96k users / 429k follows)
    const expandedBytes = new Uint8Array(
      fs.readFileSync(path.join(tsRoot, "public/social-graph-expanded.bin"))
    );
    const compactExpanded = CompactSocialGraph.fromBinary(DEFAULT_ROOT, expandedBytes);
    const sz = compactExpanded.size();
    expect(sz.users).toBeGreaterThanOrEqual(100_000);
    expect(sz.follows).toBeGreaterThanOrEqual(500_000);
    expect(sz.sizeByDistance[0]).toBe(1);
    expect(sz.sizeByDistance[1]).toBeGreaterThan(300);

    // Test setRoot recalculation parity
    const newRoot = rootFollows[0]!;
    await refMobile.setRoot(newRoot);
    compactMobile.setRoot(newRoot);
    expect(compactMobile.size().sizeByDistance).toEqual(refMobile.size().sizeByDistance);
  });

  it("round-trips binary v5 export cleanly with SocialGraph.fromBinary and supports live events", async () => {
    const a = "a".repeat(64);
    const b = "b".repeat(64);
    const c = "c".repeat(64);
    const d = "d".repeat(64);

    const g = CompactSocialGraph.empty(a);
    expect(g.applyEvent({ kind: 3, pubkey: a, created_at: 100, tags: [["p", b], ["p", c]] })).toBe(true);
    expect(g.applyEvent({ kind: 3, pubkey: b, created_at: 101, tags: [["p", c], ["p", d]] })).toBe(true);
    expect(g.applyEvent({ kind: 10000, pubkey: a, created_at: 102, tags: [["p", d]] })).toBe(true);

    expect(g.getFollowDistance(a)).toBe(0);
    expect(g.getFollowDistance(b)).toBe(1);
    expect(g.getFollowDistance(c)).toBe(1);
    expect(g.getFollowDistance(d)).toBe(2);
    expect(g.isMuting(a, d)).toBe(true);
    expect(g.followedByFriendsCountById(g.idOf(c))).toBe(1);

    // Export to v5 and decode with canonical SocialGraph
    const exported = g.toBinaryV5();
    const loaded = await SocialGraph.fromBinary(a, exported);
    expect(loaded.getFollowDistance(d)).toBe(2);
    expect(loaded.isFollowing(a, b)).toBe(true);
    expect(loaded.isMuting(a, d)).toBe(true);
    expect(loaded.size().follows).toBe(4);
    expect(loaded.size().mutes).toBe(1);

    // Subgraph extraction hides muted/overmuted node `d` altogether
    const sub = g.extractVisualSubgraph({ maxDistance: 2, nodeLimit: 50 });
    expect(sub.nodeCount).toBe(3);
    expect(sub.edgeCount).toBe(3);
    expect(sub.rootIndex).toBe(0);
    expect(sub.pubKeys).not.toContain(d);
    expect(sub.overmutedPubKeys).toContain(d);
  });

  it("indexes and ranks profiles accurately with FastProfileStore", () => {
    const a = "1".repeat(64);
    const b = "2".repeat(64);
    const c = "3".repeat(64);
    const g = CompactSocialGraph.empty(a);
    g.applyEvent({ kind: 3, pubkey: a, created_at: 10, tags: [["p", b]] });

    const store = new FastProfileStore();
    store.loadRows(
      [
        [a, "Alice Root", "alice@iris.to", "cdn.iris.to/a.png"],
        [b, "Sirius", "sirius@iris.to", "cdn.iris.to/b.png"],
        [c, "Sirius Clone", "clone@spam.example", ""],
      ],
      "test"
    );

    const hits = store.search("sirius", g, 5);
    expect(hits.length).toBe(2);
    expect(hits[0].pubKey).toBe(b);
    expect(hits[0].distance).toBe(1);
    expect(hits[0].picture).toBe("https://cdn.iris.to/b.png");
  });

  it("detects distinct communities cleanly on real expanded subgraph without root collapse", () => {
    const expandedBytes = new Uint8Array(
      fs.readFileSync(path.join(tsRoot, "public/social-graph-expanded.bin"))
    );
    const g = CompactSocialGraph.fromBinary(DEFAULT_ROOT, expandedBytes);
    const sub = g.extractVisualSubgraph({ maxDistance: 2, nodeLimit: 1000 });
    const comm = detectCommunities(sub.nodeCount, sub.edges, sub.edgeFlags, sub.rootIndex);

    expect(comm.clusterIds.length).toBe(sub.nodeCount);
    expect(comm.clusterCount).toBeGreaterThanOrEqual(4);
    // Largest cluster should not swallow the entire graph
    expect(comm.clusterSizes[0]).toBeLessThan(sub.nodeCount * 0.45);
    // Multiple substantial communities should emerge
    expect(comm.clusterSizes[3]).toBeGreaterThanOrEqual(20);
    // Root breakdown is normalized, sorted descending, and agrees with root's assigned cluster
    expect(comm.rootClusterIds.length).toBeGreaterThanOrEqual(1);
    expect(comm.rootClusterIds.length).toBe(comm.rootClusterShares.length);
    expect(comm.clusterIds[sub.rootIndex]).toBe(comm.rootClusterIds[0]);
    let shareSum = 0;
    for (let i = 0; i < comm.rootClusterShares.length; i++) {
      shareSum += comm.rootClusterShares[i];
      if (i > 0) expect(comm.rootClusterShares[i]).toBeLessThanOrEqual(comm.rootClusterShares[i - 1] + 1e-6);
    }
    expect(shareSum).toBeCloseTo(1, 4);

    // Larger subgraphs preserve >10 genuine Louvain communities without forced 10-cluster consolidation
    const sub5k = g.extractVisualSubgraph({ maxDistance: 3, nodeLimit: 5000 });
    const comm5k = detectCommunities(sub5k.nodeCount, sub5k.edges, sub5k.edgeFlags, sub5k.rootIndex);
    const largeCommunities = Array.from(comm5k.clusterSizes).filter((sz) => sz >= 20).length;
    expect(largeCommunities).toBeGreaterThan(10);
    expect(comm5k.clusterIds[sub5k.rootIndex]).toBe(comm5k.rootClusterIds[0]);

    // Optional maxClusters cap consolidates smaller communities cleanly into top-K while keeping root shares valid
    const capped10 = detectCommunities(
      sub5k.nodeCount,
      sub5k.edges,
      sub5k.edgeFlags,
      sub5k.rootIndex,
      1.12,
      10
    );
    expect(capped10.clusterCount).toBeLessThanOrEqual(10);
    expect(capped10.clusterCount).toBeGreaterThanOrEqual(6);
    expect(capped10.clusterIds[sub5k.rootIndex]).toBe(capped10.rootClusterIds[0]);
    expect(capped10.rootClusterShares.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 4);

    // Pre-consolidation fine Louvain sub-clusters are preserved and strictly nested inside macro-clusters
    expect(capped10.subClusterIds.length).toBe(sub5k.nodeCount);
    expect(capped10.subClusterCount).toBeGreaterThan(capped10.clusterCount);
    const subParent = new Int32Array(capped10.subClusterCount).fill(-1);
    for (let i = 0; i < sub5k.nodeCount; i++) {
      const sc = capped10.subClusterIds[i];
      const mc = capped10.clusterIds[i];
      expect(sc).toBeLessThan(capped10.subClusterCount);
      if (subParent[sc] === -1) subParent[sc] = mc;
      else expect(subParent[sc]).toBe(mc);
    }
  });

  it("extracts unlimited visual subgraphs without 120k clamping and clamps huge community counts safely", () => {
    const expandedBytes = new Uint8Array(
      fs.readFileSync(path.join(tsRoot, "public/social-graph-expanded.bin"))
    );
    const g = CompactSocialGraph.fromBinary(DEFAULT_ROOT, expandedBytes);
    const allVisible = g.visibleSize().users;

    // Sentinel 0 (∞) returns all reachable visible nodes rather than stopping at 100k
    const unlimited = g.extractVisualSubgraph({ maxDistance: 1000, nodeLimit: 0 });
    expect(unlimited.nodeCount).toBe(allVisible);
    expect(unlimited.nodeCount).toBeGreaterThan(100_000);
    // Spanning-edge reservation keeps every non-root reachable node connected
    expect(unlimited.edgeCount).toBeGreaterThanOrEqual(unlimited.nodeCount - 1);
    for (let i = 0; i < unlimited.distances.length; i++) {
      expect(unlimited.distances[i]).toBeLessThan(255);
    }

    // Community detection never overflows Uint16Array even with >65,535 isolated nodes
    const isolatedN = 70_000;
    const comm = detectCommunities(
      isolatedN,
      new Uint32Array([1, 2]),
      new Uint8Array([1]),
      0
    );
    expect(comm.clusterCount).toBeLessThanOrEqual(65_535);
    expect(comm.clusterSizes.length).toBe(comm.clusterCount);
    // Tail isolates must land in the last slot rather than wrapping to cluster 0
    expect(comm.clusterSizes[0]).toBeLessThan(10);
    let maxCid = 0;
    for (let i = 0; i < comm.clusterIds.length; i++) {
      if (comm.clusterIds[i] > maxCid) maxCid = comm.clusterIds[i];
    }
    expect(maxCid).toBe(comm.clusterCount - 1);
  });

  it("formats deterministic iris-kit coolNames instead of hex prefixes", () => {
    const pk = "32e1827635450ebb3c5a7d12c1f8e7b2b514439ac10a67eef3d9fd9c5c68e245";
    expect(coolName(pk)).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
    expect(coolName(pk)).toBe(coolName(pk.toUpperCase()));
    expect(formatDisplayName("", pk, "")).toBe(coolName(pk));
    expect(formatDisplayName("", pk, "alice@iris.to")).toBe("alice");
    expect(formatDisplayName("Bob", pk, "alice@iris.to")).toBe("Bob");
  });

  it("extracts sender, zapper, and #p mentions accurately for live activity", () => {
    const a = "a".repeat(64);
    const b = "b".repeat(64);
    const c = "c".repeat(64);
    const lnurl = "9".repeat(64);

    const note = extractEventActors({ kind: 1, pubkey: a, tags: [["p", b], ["p", c], ["p", a]] });
    expect(note.sender).toBe(a);
    expect(note.mentions).toEqual([b, c]);
    expect(classifyEventCategory(1)).toBe("note");

    const zap = extractEventActors({
      kind: 9735,
      pubkey: lnurl,
      tags: [["p", b], ["P", a]],
    });
    expect(zap.sender).toBe(a);
    expect(zap.mentions).toEqual([b]);
    expect(classifyEventCategory(9735)).toBe("zap");
    expect(classifyEventCategory(7)).toBe("reaction");
    expect(classifyEventCategory(6)).toBe("repost");
  });

  it("returns exact real spotlight counts and prioritized visible connections beyond visual edge caps", () => {
    const root = "0".repeat(64);
    const hub = "1".repeat(64);
    const mk = (n: number) => n.toString(16).padStart(64, "0");

    // Hub has 12 mutuals (root + 2..12), 10 one-way follows (13..22), and 15 one-way followers (23..37)
    const hubFollows = [root];
    const events: Array<{ id: string; pubkey: string; kind: number; created_at: number; tags: string[][] }> = [];
    let eid = 1;
    const pushList = (pubkey: string, targets: string[]) => {
      events.push({
        id: (eid++).toString(16).padStart(64, "0"),
        pubkey,
        kind: 3,
        created_at: 1000 + eid,
        tags: targets.map((t) => ["p", t]),
      });
    };

    const rootFollows = [hub];
    for (let i = 2; i <= 12; i++) {
      const pk = mk(i);
      hubFollows.push(pk);
      rootFollows.push(pk);
      pushList(pk, [hub]);
    }
    for (let i = 13; i <= 22; i++) {
      hubFollows.push(mk(i));
    }
    for (let i = 23; i <= 37; i++) {
      const pk = mk(i);
      rootFollows.push(pk);
      pushList(pk, [hub]);
    }
    pushList(root, rootFollows);
    pushList(hub, hubFollows);

    const g = CompactSocialGraph.empty(root);
    g.applyEvents(events);
    g.extractVisualSubgraph({ maxNodes: 100, maxDistance: 4 });

    const full = g.getNodeSpotlightConnections(hub, { maxTotal: 100 });
    expect(full.mutualCount).toBe(12);
    expect(full.outgoingCount).toBe(10);
    expect(full.incomingCount).toBe(15);
    expect(full.connections).toHaveLength(37);
    expect(full.connections.slice(0, 12).every((c) => c.dir === 1)).toBe(true);
    expect(full.connections.slice(12, 22).every((c) => c.dir === 2)).toBe(true);
    expect(full.connections.slice(22).every((c) => c.dir === 3)).toBe(true);

    // When capped, exact full-graph counts are preserved while connections stay within maxTotal
    const capped = g.getNodeSpotlightConnections(hub, {
      maxTotal: 15,
      maxMutual: 8,
      maxOutgoing: 4,
      maxIncoming: 3,
    });
    expect(capped.mutualCount).toBe(12);
    expect(capped.outgoingCount).toBe(10);
    expect(capped.incomingCount).toBe(15);
    expect(capped.connections.length).toBeLessThanOrEqual(15);
    expect(capped.connections.filter((c) => c.dir === 1).length).toBe(8);
  });

  it("defaults spotlight to follows only, falls back to followers when following is empty, and spills cap cleanly", () => {
    expect(DEFAULT_SPOTLIGHT_FILTER).toEqual({ mutual: true, outgoing: true, incoming: false });
    expect(resolveInitialSpotlightFilter({ mutualCount: 5, outgoingCount: 2, incomingCount: 100 })).toEqual({
      mutual: true,
      outgoing: true,
      incoming: false,
    });
    expect(resolveInitialSpotlightFilter({ mutualCount: 0, outgoingCount: 0, incomingCount: 42 })).toEqual({
      mutual: false,
      outgoing: false,
      incoming: true,
    });

    const mk = (n: number) => n.toString(16).padStart(64, "0");
    const connections = [
      ...Array.from({ length: 120 }, (_, i) => ({ pubKey: mk(i + 1), dir: 1 as const })),
      ...Array.from({ length: 100 }, (_, i) => ({ pubKey: mk(1000 + i), dir: 2 as const })),
      ...Array.from({ length: 120 }, (_, i) => ({ pubKey: mk(2000 + i), dir: 3 as const })),
    ];

    // Default follows-only excludes incoming followers and splits budget across mutuals + outgoing
    const followsOnly = selectSpotlightConnections(connections, DEFAULT_SPOTLIGHT_FILTER, 100);
    expect(followsOnly).toHaveLength(100);
    expect(followsOnly.some((c) => c.dir === 3)).toBe(false);
    expect(followsOnly.filter((c) => c.dir === 1)).toHaveLength(60);
    expect(followsOnly.filter((c) => c.dir === 2)).toHaveLength(40);

    // Followers-only uses the full budget on incoming followers
    const followersOnly = selectSpotlightConnections(
      connections,
      { mutual: false, outgoing: false, incoming: true },
      100
    );
    expect(followersOnly).toHaveLength(100);
    expect(followersOnly.every((c) => c.dir === 3)).toBe(true);

    // Spillover gives unused mutual slots to outgoing when mutuals are sparse
    const sparseMutuals = [
      ...Array.from({ length: 10 }, (_, i) => ({ pubKey: mk(i + 1), dir: 1 as const })),
      ...Array.from({ length: 100 }, (_, i) => ({ pubKey: mk(1000 + i), dir: 2 as const })),
    ];
    const spilled = selectSpotlightConnections(sparseMutuals, DEFAULT_SPOTLIGHT_FILTER, 100);
    expect(spilled.filter((c) => c.dir === 1)).toHaveLength(10);
    expect(spilled.filter((c) => c.dir === 2)).toHaveLength(90);
  });

  it("reports monotonic subgraph and community progress and supports ppr/bfs visual builders", () => {
    const expandedBytes = new Uint8Array(
      fs.readFileSync(path.join(tsRoot, "public/social-graph-expanded.bin"))
    );
    const g = CompactSocialGraph.fromBinary(DEFAULT_ROOT, expandedBytes);

    const extProgress: Array<{ stage: string; progress: number }> = [];
    const subPpr = g.extractVisualSubgraph({ maxDistance: 3, nodeLimit: 5000, builder: "ppr" }, (p) => {
      extProgress.push(p);
    });
    expect(subPpr.nodeCount).toBe(5000);
    expect(extProgress.length).toBeGreaterThanOrEqual(2);
    expect(extProgress[extProgress.length - 1]!.progress).toBe(1);
    for (let i = 1; i < extProgress.length; i++) {
      expect(extProgress[i]!.progress).toBeGreaterThanOrEqual(extProgress[i - 1]!.progress - 1e-9);
    }

    const commProgress: number[] = [];
    const comm = detectCommunities(
      subPpr.nodeCount,
      subPpr.edges,
      subPpr.edgeFlags,
      subPpr.rootIndex,
      1.12,
      25,
      (p) => commProgress.push(p)
    );
    expect(comm.clusterCount).toBeLessThanOrEqual(25);
    expect(commProgress.length).toBeGreaterThanOrEqual(2);
    expect(commProgress[commProgress.length - 1]).toBe(1);
    for (let i = 1; i < commProgress.length; i++) {
      expect(commProgress[i]!).toBeGreaterThanOrEqual(commProgress[i - 1]! - 1e-9);
    }

    const subBfs = g.extractVisualSubgraph({ maxDistance: 3, nodeLimit: 5000, builder: "bfs" });
    expect(subBfs.nodeCount).toBe(5000);
  });

  it("attaches Following-0 leaves to visible followers/ancestors without leaving 0-edge orphans", () => {
    const expandedBytes = new Uint8Array(
      fs.readFileSync(path.join(tsRoot, "public/social-graph-expanded.bin"))
    );
    const g = CompactSocialGraph.fromBinary(DEFAULT_ROOT, expandedBytes);
    const sub = g.extractVisualSubgraph({ maxDistance: 1000, nodeLimit: 25_000 });
    const deg = new Uint32Array(sub.nodeCount);
    for (let e = 0; e < sub.edgeCount; e++) {
      deg[sub.edges[e * 2]]++;
      deg[sub.edges[e * 2 + 1]]++;
    }
    let zeroFollowCount = 0;
    let orphanCount = 0;
    for (let i = 1; i < sub.nodeCount; i++) {
      if (sub.followingCounts[i] === 0) zeroFollowCount++;
      if (deg[i] === 0) orphanCount++;
    }
    expect(zeroFollowCount).toBeGreaterThan(0);
    expect(orphanCount).toBe(0);
  });

  it("preserves all reachable deeper hops by default and supports opt-in PPR admission gating", async () => {
    const hex = (n: number) => n.toString(16).padStart(64, "0");
    const root = hex(1);
    const d1 = hex(2);
    const d2Legit = hex(3);
    const d3Legit = hex(4);
    const d4Legit = hex(5);
    const d2Mass = hex(6);
    const d3Entry = hex(7);

    const sg = new SocialGraph(root);
    const follow = (author: string, targets: string[], createdAt: number) => {
      sg.handleEvent(
        {
          id: hex(createdAt),
          pubkey: author,
          kind: 3,
          created_at: createdAt,
          tags: targets.map((t) => ["p", t]),
          content: "",
          sig: "",
        },
        true
      );
    };

    follow(root, [d1], 100);
    const d1Targets = [d2Legit, d2Mass];
    for (let i = 100; i < 180; i++) d1Targets.push(hex(i));
    follow(d1, d1Targets, 101);
    follow(d2Legit, [d3Legit], 102);
    follow(d3Legit, [d4Legit], 103);

    const massTargets = [d3Entry];
    for (let i = 1000; i < 1250; i++) massTargets.push(hex(i));
    follow(d2Mass, massTargets, 104);

    const d4Bots: string[] = [];
    for (let i = 2000; i < 2300; i++) d4Bots.push(hex(i));
    follow(d3Entry, d4Bots, 105);

    const d5Bots: string[] = [];
    for (let i = 3000; i < 3080; i++) d5Bots.push(hex(i));
    follow(d4Bots[0]!, d5Bots, 106);

    const bytes = await toBinary(sg);
    const g = CompactSocialGraph.fromBinary(root, bytes);

    // By default (no pprMinRankRatio), Users: ∞ + Distance: ∞ shows all visible hops without dropping deep nodes
    const defaultSub = g.extractVisualSubgraph({
      maxDistance: 100,
      nodeLimit: Infinity,
      builder: "ppr",
    });
    const defaultSet = new Set(defaultSub.pubKeys);
    expect(defaultSet.has(d4Legit)).toBe(true);
    expect(defaultSet.has(d5Bots[0]!)).toBe(true);
    expect(defaultSub.userCountByDistance[5]).toBe(d5Bots.length);

    // Explicit opt-in pprMinRankRatio still gates deep low-PPR swarms even when nodeLimit is Infinity
    const pprSub = g.extractVisualSubgraph({
      maxDistance: 100,
      nodeLimit: Infinity,
      builder: "ppr",
      pprMinRankRatio: 1e-5,
    });
    const pprSet = new Set(pprSub.pubKeys);
    expect(pprSet.has(d4Legit)).toBe(true);
    expect(pprSet.has(d3Entry)).toBe(true);
    expect(pprSet.has(d4Bots[0]!)).toBe(false);
    expect(pprSet.has(d5Bots[0]!)).toBe(false);
    expect(pprSub.userCountByDistance[5] ?? 0).toBe(0);

    // With DEFAULT_PPR_MIN_RANK_RATIO (1e-9), low-follow roots still admit deep organic hops
    const gentleSub = g.extractVisualSubgraph({
      maxDistance: 100,
      nodeLimit: Infinity,
      builder: "ppr",
      pprMinRankRatio: DEFAULT_PPR_MIN_RANK_RATIO,
    });
    expect(new Set(gentleSub.pubKeys).has(d4Legit)).toBe(true);

    const bfsSub = g.extractVisualSubgraph({
      maxDistance: 100,
      nodeLimit: Infinity,
      builder: "bfs",
    });
    const bfsSet = new Set(bfsSub.pubKeys);
    expect(bfsSet.has(d5Bots[0]!)).toBe(true);
  });
});
