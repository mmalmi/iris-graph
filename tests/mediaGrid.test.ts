import { describe, expect, it, vi } from "vitest";
import type { NostrEvent } from "nostr-pubsub";
import {
  MEDIA_GRID_CHUNK_SIZE,
  buildGridLightboxPayload,
  computeGridChunkHeight,
  groupMediaGridChunks,
  projectMediaGridTiles,
  selectPrimaryNoteMedia,
  stabilizeMediaGridTiles,
} from "../src/utils/mediaGrid";
import { MAX_FEED_AUTHORS_PER_REQ, normalizeFeedAuthors } from "../src/utils/liveNostr";
import { eventHasMedia, getEventMedia } from "../src/utils/noteParser";

function makeHex(seed: number): string {
  return seed.toString(16).padStart(64, "0");
}

function makeNote(idSeed: number, content: string, tags: string[][] = [], createdAt = 1_750_000_000): NostrEvent {
  return {
    id: makeHex(idSeed),
    pubkey: makeHex(idSeed + 10_000),
    kind: 1,
    created_at: createdAt,
    content,
    tags,
    sig: "0".repeat(128),
  };
}

describe("mediaGrid utilities", () => {
  it("caches event media extraction and prefers images over videos as primary grid thumbnail", () => {
    const ev = makeNote(
      1,
      "Clip https://cdn.example.com/clip.mp4 and photo https://cdn.example.com/pic.jpg",
      [["imeta", "url https://cdn.example.com/pic.jpg", "dim 1200x800", "alt Sunset"]]
    );
    const first = getEventMedia(ev);
    const second = getEventMedia(ev);
    expect(second).toBe(first);
    expect(eventHasMedia(ev)).toBe(true);
    expect(first).toHaveLength(2);
    expect(selectPrimaryNoteMedia(first)).toMatchObject({
      kind: "image",
      url: "https://cdn.example.com/pic.jpg",
      width: 1200,
      height: 800,
      alt: "Sunset",
    });
  });

  it("projects one deduplicated tile per media post and builds flattened lightbox payload with source events", () => {
    const textOnly = makeNote(10, "Just text with no attachments");
    const multiImg = makeNote(
      11,
      "Two shots https://cdn.example.com/a.jpg https://cdn.example.com/b.png"
    );
    const videoOnly = makeNote(12, "Watch https://cdn.example.com/v.mp4");

    const tiles = projectMediaGridTiles([
      { key: "k0", event: textOnly },
      { key: "k1", event: multiImg },
      { key: "k1-dup", event: multiImg },
      { key: "k2", event: videoOnly },
    ]);

    expect(tiles).toHaveLength(2);
    expect(tiles[0]!.media).toHaveLength(2);
    expect(tiles[1]!.primary.kind).toBe("video");

    const payload = buildGridLightboxPayload(tiles, 1);
    expect(payload.index).toBe(2);
    expect(payload.items).toHaveLength(3);
    expect(payload.items[0]!.event?.id).toBe(multiImg.id);
    expect(payload.items[2]!.event?.id).toBe(videoOnly.id);
  });

  it("groups tiles into 3-column-aligned chunks and computes exact geometric chunk heights", () => {
    const items = Array.from({ length: 26 }, (_, i) => ({
      key: `k-${i}`,
      event: makeNote(100 + i, `https://cdn.example.com/${i}.jpg`, [], 1_750_000_000 - i),
    }));
    const tiles = projectMediaGridTiles(items);
    const chunks = groupMediaGridChunks(tiles, MEDIA_GRID_CHUNK_SIZE);

    expect(chunks).toHaveLength(3);
    expect(chunks[0]).toMatchObject({ index: 0, startTileIndex: 0, complete: true });
    expect(chunks[0]!.tiles).toHaveLength(12);
    expect(chunks[1]).toMatchObject({ index: 1, startTileIndex: 12, complete: true });
    expect(chunks[1]!.tiles).toHaveLength(12);
    expect(chunks[2]).toMatchObject({ index: 2, startTileIndex: 24, complete: false });
    expect(chunks[2]!.tiles).toHaveLength(2);

    // 304px width with 2px gaps across 3 cols => tileSize = (304 - 4) / 3 = 100px
    // 12 tiles = 4 rows => 4*100 + 3*2 = 406px
    expect(computeGridChunkHeight(12, 304, 2, 3)).toBe(406);
    expect(computeGridChunkHeight(2, 304, 2, 3)).toBe(100);
    expect(computeGridChunkHeight(0, 304, 2, 3)).toBe(0);
  });

  it("skips DOM viewport measurement on pure bottom appends and locks visible rows when scrolled down", () => {
    const tiles = Array.from({ length: 6 }, (_, i) => ({
      key: `t-${i}`,
      event: makeNote(200 + i, `https://cdn.example.com/${i}.jpg`),
    }));
    const prev = tiles.slice(0, 4);
    const measureSpy = vi.fn(() => ({
      scrolledDown: true,
      firstVisibleIndex: 1,
      lastVisibleIndex: 3,
    }));

    // Pure bottom append: skips viewport measurement completely
    const appended = stabilizeMediaGridTiles({
      previous: prev,
      candidate: tiles,
      measureViewport: measureSpy,
    });
    expect(measureSpy).not.toHaveBeenCalled();
    expect(appended.map((t) => t.key)).toEqual(["t-0", "t-1", "t-2", "t-3", "t-4", "t-5"]);

    // Mid-list insertion while scrolled down: keeps visible prefix stationary
    const lateInsert = { key: "t-late", event: makeNote(999, "https://cdn.example.com/late.jpg") };
    const stabilized = stabilizeMediaGridTiles({
      previous: prev,
      candidate: [prev[0]!, lateInsert, prev[1]!, prev[2]!, prev[3]!, tiles[4]!],
      measureViewport: measureSpy,
    });
    expect(measureSpy).toHaveBeenCalledTimes(1);
    expect(stabilized.map((t) => t.key)).toEqual(["t-0", "t-1", "t-2", "t-3", "t-4"]);
  });

  it("deduplicates, validates, and caps multi-author relay feed lists safely under filter limits", () => {
    const raw = [
      "not-a-pubkey",
      makeHex(1).toUpperCase(),
      makeHex(1),
      ...Array.from({ length: 300 }, (_, i) => makeHex(i + 1)),
    ];
    const capped = normalizeFeedAuthors(raw, MAX_FEED_AUTHORS_PER_REQ);
    expect(capped).toHaveLength(MAX_FEED_AUTHORS_PER_REQ);
    expect(capped[0]).toBe(makeHex(1));
    expect(new Set(capped).size).toBe(MAX_FEED_AUTHORS_PER_REQ);

    // Filter JSON byte size for 160 authors stays well under 32 KiB transport cap
    const payloadBytes = new TextEncoder().encode(
      JSON.stringify([{ kinds: [1, 20, 21, 22], authors: capped, limit: 64 }])
    ).byteLength;
    expect(payloadBytes).toBeLessThan(16_384);
  });
});
