import { afterEach, describe, expect, it, vi } from "vitest";
import { HashTree, MemoryStore, nhashEncode, toHex } from "@hashtree/core";
import { NostrEventStore } from "@hashtree/nostr";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent } from "nostr-pubsub";
import { warmupVerifier } from "nostr-pubsub/verify";
import {
  LiveNostrActivityStream,
  P2P_ALLOWED_KINDS,
  resolveP2PDiscoveryRelays,
} from "../src/utils/liveActivityStream";
import {
  createHashtreeNostrIndexSource,
  resolveIndexReadBlossomServers,
} from "../src/utils/hashtreeIndexSource";
import {
  loadHashtreeObjectUrl,
  resetHashtreeMediaForTests,
  resolveMediaReadBlossomServers,
} from "../src/utils/hashtreeMedia";
import { registerActiveP2PBlockFetcher } from "../src/utils/p2pBlockBridge";
import { fetchAuthorsPostsPage, closeLiveUserFetcher } from "../src/utils/liveNostr";

afterEach(async () => {
  registerActiveP2PBlockFetcher(null);
  resetHashtreeMediaForTests();
  await closeLiveUserFetcher();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("LiveNostrActivityStream visibility gating and P2P config", () => {
  it("pauses 55ms dripTimer and 1500ms statsTimer when tab is hidden and resumes on visible", async () => {
    await warmupVerifier().catch(() => false);
    vi.useFakeTimers();
    let visibilityState: DocumentVisibilityState = "visible";
    const listeners = new Set<() => void>();
    vi.stubGlobal("document", {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: (event: string, fn: () => void) => {
        if (event === "visibilitychange") listeners.add(fn);
      },
      removeEventListener: (event: string, fn: () => void) => {
        if (event === "visibilitychange") listeners.delete(fn);
      },
    });

    const statsCalls: number[] = [];
    const twinkles: number[] = [];
    const stream = new LiveNostrActivityStream(
      {
        onTwinkle: (idx) => twinkles.push(idx),
        onMention: () => {},
        onStats: () => statsCalls.push(Date.now()),
      },
      { relays: [], enableP2P: false }
    );

    try {
      stream.setMode("live");
      await vi.advanceTimersByTimeAsync(10);
      const afterStart = statsCalls.length;
      expect(afterStart).toBeGreaterThanOrEqual(1);

      // Enqueue two effects manually to observe drip timer behavior.
      (stream as unknown as { enqueue: (e: unknown) => void }).enqueue({
        type: "twinkle",
        nodeIdx: 1,
        category: "note",
        fromP2P: false,
        preview: { kind: 1, icon: "note" },
      });
      await vi.advanceTimersByTimeAsync(60);
      expect(twinkles).toEqual([1]);

      // Advance 1500ms while visible -> stats timer fires.
      await vi.advanceTimersByTimeAsync(1500);
      expect(statsCalls.length).toBeGreaterThan(afterStart);

      // Hide tab -> both 55ms dripTimer and 1500ms statsTimer stop completely.
      visibilityState = "hidden";
      listeners.forEach((fn) => fn());
      const statsAtHide = statsCalls.length;
      (stream as unknown as { enqueue: (e: unknown) => void }).enqueue({
        type: "twinkle",
        nodeIdx: 2,
        category: "note",
        fromP2P: false,
        preview: { kind: 1, icon: "note" },
      });

      await vi.advanceTimersByTimeAsync(10_000);
      expect(twinkles).toEqual([1]);
      expect(statsCalls.length).toBe(statsAtHide);

      // Become visible again -> resumes immediately and drains queued twinkle + stats.
      visibilityState = "visible";
      listeners.forEach((fn) => fn());
      expect(statsCalls.length).toBe(statsAtHide + 1);
      await vi.advanceTimersByTimeAsync(60);
      expect(twinkles).toEqual([1, 2]);
      await vi.advanceTimersByTimeAsync(1500);
      expect(statsCalls.length).toBe(statsAtHide + 2);
    } finally {
      stream.destroy();
      expect(listeners.size).toBe(0);
    }
  });

  it("includes 30064/30078 in P2P_ALLOWED_KINDS and respects custom or empty relay lists", () => {
    expect(P2P_ALLOWED_KINDS).toContain(30064);
    expect(P2P_ALLOWED_KINDS).toContain(30078);
    expect(P2P_ALLOWED_KINDS).toContain(37195);

    expect(resolveP2PDiscoveryRelays([])).toEqual([]);
    expect(resolveP2PDiscoveryRelays(["wss://custom.relay.example/"])).toEqual([
      "wss://custom.relay.example",
    ]);
    expect(resolveP2PDiscoveryRelays(undefined).length).toBeGreaterThan(0);
  });
});

describe("P2P block fallback and Blossom-free mode in hashtreeIndexSource & hashtreeMedia", () => {
  it("resolves index queries and media attachments via P2P before Blossom and skips HTTP when blossomServers is empty", async () => {
    expect(resolveIndexReadBlossomServers({ blossomServers: [] })).toEqual([]);
    expect(resolveIndexReadBlossomServers({ envRaw: "" })).toEqual([]);
    expect(resolveIndexReadBlossomServers({ envRaw: null }).length).toBe(2);
    expect(resolveMediaReadBlossomServers({ blossomServers: [] })).toEqual([]);
    expect(resolveMediaReadBlossomServers({ envRaw: "" })).toEqual([]);
    expect(resolveMediaReadBlossomServers({ envRaw: null }).length).toBe(2);

    const p2pBlocks = new MemoryStore();
    const eventStore = new NostrEventStore(p2pBlocks);
    const aliceSk = generateSecretKey();
    const alicePk = getPublicKey(aliceSk);
    const archiveSk = generateSecretKey();
    const archivePk = getPublicKey(archiveSk);
    const now = Math.floor(Date.now() / 1000);

    const note = finalizeEvent(
      { kind: 1, created_at: now - 30, tags: [], content: "Served via P2P block fallback" },
      aliceSk
    );
    const rootCid = await eventStore.build(null, [note]);
    expect(rootCid).not.toBeNull();
    const rootEvent: NostrEvent = finalizeEvent(
      {
        kind: 30064,
        created_at: now,
        tags: [
          ["d", "nostr-event-index"],
          ["l", "hashtree"],
          ["hash", toHex(rootCid!.hash)],
          ...(rootCid!.key ? [["key", toHex(rootCid!.key)]] : []),
        ],
        content: "",
      },
      archiveSk
    );

    const mediaTree = new HashTree({ store: p2pBlocks });
    const fileBytes = new TextEncoder().encode("hello-p2p-media");
    const putMedia = await mediaTree.putFile(fileBytes);
    const mediaNhash = nhashEncode(putMedia.cid);

    let p2pHits = 0;
    registerActiveP2PBlockFetcher(async (hash) => {
      const data = await p2pBlocks.get(hash);
      if (data) p2pHits++;
      return data;
    });

    const httpCalls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      httpCalls.push(String(input));
      return new Response(null, { status: 500 });
    });

    const managed = createHashtreeNostrIndexSource({
      blossomServers: [],
      expectedAuthor: archivePk,
      initialRootEvent: rootEvent,
      useBundledFallback: false,
    });

    try {
      const req = fetchAuthorsPostsPage([alicePk], {
        kinds: [1],
        limit: 10,
        relays: [],
        sources: [managed.source],
        useHashtreeIndex: false,
        timeoutMs: 3_000,
      });
      const events = await req.promise;
      expect(events.map((e) => e.id)).toEqual([note.id]);
      expect(p2pHits).toBeGreaterThan(0);
      expect(httpCalls).toEqual([]);

      const p2pHitsBeforeMedia = p2pHits;
      const resolved = await loadHashtreeObjectUrl(`htree://${mediaNhash}/greeting.txt`, {
        blossomServers: [],
      });
      expect(resolved.filename).toBe("greeting.txt");
      expect(resolved.url.startsWith("blob:")).toBe(true);
      expect(p2pHits).toBeGreaterThan(p2pHitsBeforeMedia);
      expect(httpCalls).toEqual([]);
    } finally {
      managed.close();
    }
  });
});
