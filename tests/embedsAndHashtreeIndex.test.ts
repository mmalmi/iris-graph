import { describe, expect, it, afterEach } from "vitest";
import { MemoryStore, toHex } from "@hashtree/core";
import { NostrEventStore } from "@hashtree/nostr";
import * as nip19 from "nostr-tools/nip19";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import type { NostrEvent } from "nostr-pubsub";
import {
  clearKnownEvents,
  decodeCardRoute,
  getKnownEventByAddress,
  primeKnownEvent,
} from "../src/utils/cardRouteStack";
import {
  BUNDLED_EVENT_INDEX_ROOT_EVENT,
  createHashtreeNostrIndexSource,
  supportsHashtreeIndexFilter,
  validateSignedIndexRootEvent,
} from "../src/utils/hashtreeIndexSource";
import {
  closeLiveUserFetcher,
  fetchAuthorsPostsPage,
  fetchEventByAddress,
  fetchTopicEventsPage,
} from "../src/utils/liveNostr";
import { buildGridLightboxPayload, selectPrimaryNoteMedia } from "../src/utils/mediaGrid";
import {
  getEventMedia,
  getLongformMetadata,
  getSensitiveMediaWarning,
  parseNoteContent,
} from "../src/utils/noteParser";
import {
  clearReferencedNoteCache,
  decodeEventReference,
  getCachedReferencedNote,
} from "../src/utils/referencedNotes";
import {
  deterministicShuffleCopy,
  nextShuffleSeed,
  paginateRelationItems,
} from "../src/utils/seededShuffle";
import { settingsStore } from "../src/utils/settings";
import type { RelationUserItem } from "../src/worker/protocol";

const SAMPLE_HEX_ID = "a".repeat(64);
const SAMPLE_HEX_PK = "b".repeat(64);
const SAMPLE_NHASH =
  "nhash1qqsqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";

function toPubsubEvent(ev: ReturnType<typeof finalizeEvent>): NostrEvent {
  return {
    id: ev.id,
    pubkey: ev.pubkey,
    created_at: ev.created_at,
    kind: ev.kind,
    tags: ev.tags,
    content: ev.content,
    sig: ev.sig,
  };
}

describe("noteParser iris-social embed parity", () => {
  it("parses YouTube watch, short, shorts, live, and playlist URLs into youtube embeds", () => {
    const parsed = parseNoteContent(
      [
        "Watch https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        "Short https://youtu.be/abcDEF12345",
        "Shorts https://youtube.com/shorts/shortID1234",
        "Live https://www.youtube.com/live/liveID12345",
      ].join("\n")
    );
    const yt = parsed.media.filter((m) => m.kind === "youtube");
    expect(yt.length).toBe(4);
    expect(yt[0]).toMatchObject({
      kind: "youtube",
      embedUrl: "https://www.youtube.com/embed/dQw4w9WgXcQ",
    });
    expect(yt[1]).toMatchObject({
      kind: "youtube",
      embedUrl: "https://www.youtube.com/embed/abcDEF12345",
    });
    expect(yt[2]).toMatchObject({
      kind: "youtube",
      embedUrl: "https://www.youtube.com/embed/shortID1234",
    });
    expect(yt[3]).toMatchObject({
      kind: "youtube",
      embedUrl: "https://www.youtube.com/embed/liveID12345",
    });
  });

  it("parses audio URLs and Hashtree image, video, audio, and file attachments", () => {
    const parsed = parseNoteContent(
      [
        "Track https://cdn.example.com/song.mp3",
        `htree://${SAMPLE_NHASH}/photo.png`,
        `htree://${SAMPLE_NHASH}/clip.mp4`,
        `htree://${SAMPLE_NHASH}/voice.ogg`,
        `htree://${SAMPLE_NHASH}/whitepaper.pdf`,
      ].join("\n")
    );
    expect(parsed.media.map((m) => m.kind)).toEqual(["audio", "image", "video", "audio", "file"]);
    expect(parsed.media[1]).toMatchObject({
      kind: "image",
      isHashtree: true,
      filename: "photo.png",
    });
    expect(parsed.media[4]).toMatchObject({
      kind: "file",
      isHashtree: true,
      filename: "whitepaper.pdf",
    });
  });

  it("extracts inline note1, nevent1, and naddr1 references with decoded metadata", () => {
    const note = nip19.noteEncode(SAMPLE_HEX_ID);
    const nevent = nip19.neventEncode({
      id: SAMPLE_HEX_ID,
      author: SAMPLE_HEX_PK,
      relays: ["wss://relay.damus.io"],
    });
    const naddr = nip19.naddrEncode({
      kind: 30023,
      pubkey: SAMPLE_HEX_PK,
      identifier: "hello-world",
      relays: ["wss://nos.lol"],
    });

    const parsed = parseNoteContent(`Check nostr:${note} and nostr:${nevent} and nostr:${naddr}`);
    const refs = parsed.segments.filter((s) => s.type === "event-ref");
    expect(refs).toHaveLength(3);
    expect(refs[0]).toMatchObject({
      type: "event-ref",
      entityType: "note",
      eventId: SAMPLE_HEX_ID,
    });
    expect(refs[1]).toMatchObject({
      type: "event-ref",
      entityType: "nevent",
      eventId: SAMPLE_HEX_ID,
      author: SAMPLE_HEX_PK,
      relays: ["wss://relay.damus.io"],
    });
    expect(refs[2]).toMatchObject({
      type: "event-ref",
      entityType: "naddr",
      kind: 30023,
      pubkey: SAMPLE_HEX_PK,
      identifier: "hello-world",
      relays: ["wss://nos.lol"],
    });
  });

  it("extracts NIP-23 longform metadata, cover image, and NIP-36 / #nsfw warnings", () => {
    const article = {
      kind: 30023,
      content: "Article body text",
      tags: [
        ["d", "my-article"],
        ["title", "Decentralized Social Graphs"],
        ["summary", "How hashtrees index Nostr"],
        ["image", "https://cdn.example.com/cover.jpg"],
        ["content-warning", "Spoilers ahead"],
      ],
    };
    expect(getLongformMetadata(article)).toEqual({
      title: "Decentralized Social Graphs",
      summary: "How hashtrees index Nostr",
      image: "https://cdn.example.com/cover.jpg",
    });
    expect(getEventMedia(article)).toEqual([
      { kind: "image", url: "https://cdn.example.com/cover.jpg", alt: "Decentralized Social Graphs" },
    ]);
    expect(getSensitiveMediaWarning(article)).toBe("Spoilers ahead");
    expect(getSensitiveMediaWarning({ content: "Check this #nsfw pic", tags: [] })).toBe(
      "Sensitive media"
    );
    expect(getSensitiveMediaWarning({ content: "Safe post", tags: [] })).toBeNull();
  });

  it("selects primary grid media in priority order and excludes non-lightbox file attachments", () => {
    const media = [
      { kind: "file" as const, url: `htree://${SAMPLE_NHASH}/doc.pdf`, filename: "doc.pdf", isHashtree: true as const },
      { kind: "audio" as const, url: "https://cdn.example.com/a.mp3" },
      {
        kind: "youtube" as const,
        url: "https://youtu.be/dQw4w9WgXcQ",
        embedUrl: "https://www.youtube.com/embed/dQw4w9WgXcQ",
        label: "YouTube",
      },
    ];
    expect(selectPrimaryNoteMedia(media)?.kind).toBe("youtube");

    const ev: NostrEvent = {
      id: SAMPLE_HEX_ID,
      pubkey: SAMPLE_HEX_PK,
      created_at: 1700000000,
      kind: 1,
      tags: [],
      content: "",
      sig: "0".repeat(128),
    };
    const payload = buildGridLightboxPayload(
      [{ key: "k1", event: ev, primary: media[2]!, media }],
      0
    );
    expect(payload.items.map((i) => i.kind)).toEqual(["audio", "youtube"]);
    expect(payload.items[1]?.embedUrl).toBe("https://www.youtube.com/embed/dQw4w9WgXcQ");
  });
});

describe("cardRouteStack & referencedNotes naddr support", () => {
  afterEach(() => {
    clearKnownEvents();
    clearReferencedNoteCache();
  });

  it("decodes naddr1 routes and resolves primed addressable events synchronously", () => {
    const naddr = nip19.naddrEncode({
      kind: 30023,
      pubkey: SAMPLE_HEX_PK,
      identifier: "intro-guide",
      relays: ["wss://relay.damus.io"],
    });
    const route = decodeCardRoute(naddr);
    expect(route).toEqual({
      kind: "thread",
      key: `thread:addr:30023:${SAMPLE_HEX_PK}:intro-guide`,
      eventId: "",
      address: { kind: 30023, pubkey: SAMPLE_HEX_PK, identifier: "intro-guide" },
      authorHint: SAMPLE_HEX_PK,
      relaysHint: ["wss://relay.damus.io"],
    });

    const ev: NostrEvent = {
      id: SAMPLE_HEX_ID,
      pubkey: SAMPLE_HEX_PK,
      created_at: 1700000100,
      kind: 30023,
      tags: [["d", "intro-guide"], ["title", "Intro"]],
      content: "Welcome!",
      sig: "0".repeat(128),
    };
    primeKnownEvent(ev);
    expect(getKnownEventByAddress(30023, SAMPLE_HEX_PK, "intro-guide")?.id).toBe(SAMPLE_HEX_ID);

    const decodedRef = decodeEventReference(naddr);
    expect(decodedRef).toMatchObject({
      kind: "address",
      address: { kind: 30023, pubkey: SAMPLE_HEX_PK, identifier: "intro-guide" },
    });
    expect(getCachedReferencedNote(naddr)?.id).toBe(SAMPLE_HEX_ID);
  });
});

describe("hashtree Nostr event index settings & zero-relay queries", () => {
  afterEach(async () => {
    settingsStore.update({ useHashtreeIndex: true });
    await closeLiveUserFetcher();
  });

  it("enables useHashtreeIndex by default and toggles cleanly in settingsStore", () => {
    expect(settingsStore.getState().useHashtreeIndex).toBe(true);
    settingsStore.update({ useHashtreeIndex: false });
    expect(settingsStore.getState().useHashtreeIndex).toBe(false);
    settingsStore.update({ useHashtreeIndex: true });
    expect(settingsStore.getState().useHashtreeIndex).toBe(true);
  });

  it("validates bundled archive root event signature and filter support", () => {
    expect(verifyEvent(BUNDLED_EVENT_INDEX_ROOT_EVENT as Parameters<typeof verifyEvent>[0])).toBe(true);
    expect(validateSignedIndexRootEvent(BUNDLED_EVENT_INDEX_ROOT_EVENT)).not.toBeNull();

    expect(supportsHashtreeIndexFilter({ authors: [SAMPLE_HEX_PK], kinds: [1], limit: 20 })).toBe(true);
    expect(supportsHashtreeIndexFilter({ "#t": ["bitcoin"], kinds: [1] })).toBe(true);
    expect(supportsHashtreeIndexFilter({ ids: [SAMPLE_HEX_ID] })).toBe(true);
    expect(supportsHashtreeIndexFilter({ search: "nostr" })).toBe(false);
    expect(supportsHashtreeIndexFilter({ "#e": ["not-a-hex-id"] })).toBe(false);
  });

  it("loads cluster notes, topic posts, and naddr articles via hashtree-index with ZERO relay connections", async () => {
    const store = new MemoryStore();
    const eventStore = new NostrEventStore(store);

    const aliceSk = generateSecretKey();
    const alicePk = getPublicKey(aliceSk);
    const bobSk = generateSecretKey();
    const bobPk = getPublicKey(bobSk);
    const archiveSk = generateSecretKey();
    const archivePk = getPublicKey(archiveSk);

    const now = Math.floor(Date.now() / 1000);
    const aliceNote = finalizeEvent(
      {
        kind: 1,
        created_at: now - 120,
        tags: [["t", "bitcoin"]],
        content: "Alice cluster note about #bitcoin",
      },
      aliceSk
    );
    const bobNote = finalizeEvent(
      {
        kind: 1,
        created_at: now - 60,
        tags: [["t", "nostr"]],
        content: "Bob cluster note about #nostr",
      },
      bobSk
    );
    const aliceArticle = finalizeEvent(
      {
        kind: 30023,
        created_at: now - 30,
        tags: [
          ["d", "zero-relay-guide"],
          ["title", "Zero Relay Guide"],
        ],
        content: "Longform article served purely from hashtree index",
      },
      aliceSk
    );

    const rootCid = await eventStore.build(null, [aliceNote, bobNote, aliceArticle]);
    const rootEvent = toPubsubEvent(
      finalizeEvent(
        {
          kind: 30064,
          created_at: now,
          tags: [
            ["d", "nostr-event-index"],
            ["l", "hashtree"],
            ["hash", toHex(rootCid.hash)],
            ...(rootCid.key ? [["key", toHex(rootCid.key)]] : []),
          ],
          content: "",
        },
        archiveSk
      )
    );

    // Untrusted publisher should be rejected by default
    expect(validateSignedIndexRootEvent(rootEvent)).toBeNull();

    const managed = createHashtreeNostrIndexSource({
      store,
      expectedAuthor: archivePk,
      initialRootEvent: rootEvent,
      useBundledFallback: false,
    });

    try {
      // 1. Cluster author notes with relays: []
      const clusterReq = fetchAuthorsPostsPage([alicePk, bobPk], {
        kinds: [1],
        limit: 20,
        relays: [],
        sources: [managed.source],
        useHashtreeIndex: false,
        timeoutMs: 3_000,
      });
      const clusterPosts = await clusterReq.promise;
      expect(clusterPosts.map((e) => e.id).sort()).toEqual([aliceNote.id, bobNote.id].sort());

      // 2. Topic #bitcoin events with relays: []
      const topicReq = fetchTopicEventsPage(["bitcoin"], {
        kinds: [1],
        limit: 20,
        relays: [],
        sources: [managed.source],
        useHashtreeIndex: false,
        timeoutMs: 3_000,
      });
      const topicPosts = await topicReq.promise;
      expect(topicPosts.map((e) => e.id)).toEqual([aliceNote.id]);

      // 3. Addressable NIP-23 article via naddr with relays: []
      const articleReq = fetchEventByAddress(
        { kind: 30023, pubkey: alicePk, identifier: "zero-relay-guide" },
        {
          relays: [],
          sources: [managed.source],
          useHashtreeIndex: false,
          timeoutMs: 3_000,
        }
      );
      const loadedArticle = await articleReq.promise;
      expect(loadedArticle?.id).toBe(aliceArticle.id);
    } finally {
      managed.close();
    }
  });
});

describe("seededShuffle & infinite people pagination", () => {
  it("paginates deterministically without duplicates and changes order on shuffle", () => {
    const people: RelationUserItem[] = Array.from({ length: 60 }, (_, idx) => ({
      pubKey: idx.toString(16).padStart(64, "0"),
      name: `User ${idx}`,
      distance: 1 + (idx % 3),
      followedByFriendsCount: idx % 5,
      followerCount: 100 - idx,
    }));

    const p0 = paginateRelationItems(people, 0, 24, 0);
    const p1 = paginateRelationItems(people, 24, 24, 0);
    const p2 = paginateRelationItems(people, 48, 24, 0);
    expect(p0.items).toHaveLength(24);
    expect(p0.hasMore).toBe(true);
    expect(p1.items).toHaveLength(24);
    expect(p1.hasMore).toBe(true);
    expect(p2.items).toHaveLength(12);
    expect(p2.hasMore).toBe(false);
    expect([...p0.items, ...p1.items, ...p2.items].map((u) => u.pubKey)).toEqual(
      people.map((u) => u.pubKey)
    );

    const seedA = nextShuffleSeed(0);
    const seedB = nextShuffleSeed(seedA);
    expect(seedA).not.toBe(0);
    expect(seedB).not.toBe(seedA);

    const shuffledPages = [
      ...paginateRelationItems(people, 0, 24, seedA).items,
      ...paginateRelationItems(people, 24, 24, seedA).items,
      ...paginateRelationItems(people, 48, 24, seedA).items,
    ];
    expect(new Set(shuffledPages.map((u) => u.pubKey)).size).toBe(60);
    expect(shuffledPages.map((u) => u.pubKey)).not.toEqual(people.map((u) => u.pubKey));
    expect(deterministicShuffleCopy(people, seedA).map((u) => u.pubKey)).toEqual(
      shuffledPages.map((u) => u.pubKey)
    );
    expect(deterministicShuffleCopy(people, seedB).map((u) => u.pubKey)).not.toEqual(
      shuffledPages.map((u) => u.pubKey)
    );
  });
});
