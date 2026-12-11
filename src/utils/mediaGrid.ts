import type { NostrEvent } from "nostr-pubsub";
import type { MediaModalItem } from "./mediaModal";
import { getEventMedia, type NoteMedia } from "./noteParser";

export type FeedViewMode = "feed" | "media-grid";

export const MEDIA_GRID_COLUMNS = 3;
/** Fixed 4-row chunks (divisible by 3) so offscreen chunks park cleanly without ragged rows. */
export const MEDIA_GRID_CHUNK_SIZE = 12;
export const MEDIA_GRID_GAP_PX = 2;

const STORAGE_KEY_FEED_VIEWS = "iris.graph.feedViews.v1";

export interface MediaGridTile {
  key: string;
  event: NostrEvent;
  primary: NoteMedia;
  media: readonly NoteMedia[];
}

export interface MediaGridChunk {
  key: string;
  index: number;
  startTileIndex: number;
  tiles: MediaGridTile[];
  complete: boolean;
}

export interface MediaGridViewportWindow {
  scrolledDown: boolean;
  firstVisibleIndex: number;
  lastVisibleIndex: number;
}

export function normalizeFeedViewMode(value: unknown): FeedViewMode {
  return value === "media-grid" ? "media-grid" : "feed";
}

export function readStoredFeedViewMode(scope: string): FeedViewMode {
  if (typeof window === "undefined" || !scope) return "feed";
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_FEED_VIEWS);
    if (!raw) return "feed";
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return normalizeFeedViewMode(parsed?.[scope]);
  } catch {
    return "feed";
  }
}

export function saveStoredFeedViewMode(scope: string, mode: FeedViewMode): void {
  if (typeof window === "undefined" || !scope) return;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_FEED_VIEWS);
    const parsed =
      raw && raw.startsWith("{") ? (JSON.parse(raw) as Record<string, string>) : {};
    if (mode === "feed") {
      delete parsed[scope];
    } else {
      parsed[scope] = mode;
    }
    const keys = Object.keys(parsed);
    if (keys.length === 0) {
      window.localStorage.removeItem(STORAGE_KEY_FEED_VIEWS);
    } else {
      window.localStorage.setItem(STORAGE_KEY_FEED_VIEWS, JSON.stringify(parsed));
    }
  } catch {
    // Ignore restricted/full storage environments
  }
}

const GRID_MEDIA_PRIORITY: Record<NoteMedia["kind"], number> = {
  image: 0,
  video: 1,
  youtube: 2,
  audio: 3,
  file: 4,
};

/** Prefer visual media (image > video > youtube > audio) for square grid tiles. */
export function selectPrimaryNoteMedia(media: readonly NoteMedia[]): NoteMedia | null {
  let best: NoteMedia | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (let i = 0; i < media.length; i++) {
    const candidate = media[i]!;
    if (candidate.kind === "file") continue;
    const rank = GRID_MEDIA_PRIORITY[candidate.kind];
    if (rank < bestRank) {
      best = candidate;
      bestRank = rank;
      if (rank === 0) return best;
    }
  }
  return best;
}

/**
 * Project a feed item list into deduplicated square grid tiles (one tile per media-bearing post).
 * Uses WeakMap-cached event media extraction so repeated reactive updates stay O(N) without reparsing.
 */
export function projectMediaGridTiles(
  items: readonly { key: string; event: NostrEvent }[]
): MediaGridTile[] {
  const tiles: MediaGridTile[] = [];
  const seenEventIds = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const eid = item.event.id.toLowerCase();
    if (seenEventIds.has(eid)) continue;
    const media = getEventMedia(item.event).filter((m) => m.kind !== "file");
    const primary = selectPrimaryNoteMedia(media);
    if (!primary) continue;
    seenEventIds.add(eid);
    tiles.push({
      key: item.key,
      event: item.event,
      primary,
      media,
    });
  }
  return tiles;
}

/**
 * Build a flattened lightbox carousel snapshot for all loaded grid tiles so swiping
 * or arrow keys browse cleanly across photos/videos/embeds while preserving each item's source post.
 */
export function buildGridLightboxPayload(
  tiles: readonly MediaGridTile[],
  clickedTileIndex: number
): { items: MediaModalItem[]; index: number } {
  const items: MediaModalItem[] = [];
  let startIndex = 0;
  for (let i = 0; i < tiles.length; i++) {
    const tile = tiles[i]!;
    if (i === clickedTileIndex) startIndex = items.length;
    for (let j = 0; j < tile.media.length; j++) {
      const m = tile.media[j]!;
      if (m.kind === "file") continue;
      if (m.kind === "youtube") {
        items.push({
          kind: "youtube",
          url: m.url,
          embedUrl: m.embedUrl,
          label: m.label,
          alt: m.alt,
          event: tile.event,
        });
        continue;
      }
      items.push({
        kind: m.kind,
        url: m.url,
        alt: m.alt,
        blurhash: m.blurhash,
        width: m.width,
        height: m.height,
        isHashtree: m.isHashtree,
        filename: m.filename,
        event: tile.event,
      });
    }
  }
  return { items, index: startIndex };
}

/**
 * Group grid tiles into complete multi-row chunks (default 12 = 4 rows x 3 cols)
 * so offscreen chunks can park/unmount all inner DOM & decoded images as a single unit.
 */
export function groupMediaGridChunks(
  tiles: readonly MediaGridTile[],
  chunkSize = MEDIA_GRID_CHUNK_SIZE
): MediaGridChunk[] {
  const safeSize = Math.max(MEDIA_GRID_COLUMNS, chunkSize - (chunkSize % MEDIA_GRID_COLUMNS));
  const chunks: MediaGridChunk[] = [];
  for (let start = 0; start < tiles.length; start += safeSize) {
    const slice = tiles.slice(start, start + safeSize);
    const index = chunks.length;
    chunks.push({
      key: slice[0]?.key ?? `grid-chunk-${index}`,
      index,
      startTileIndex: start,
      tiles: slice,
      complete: slice.length === safeSize,
    });
  }
  return chunks;
}

/**
 * Exact geometric height of a 3-column square grid chunk for a given container width.
 * Deterministic math guarantees zero layout jump when parking or resizing offscreen chunks.
 */
export function computeGridChunkHeight(
  tileCount: number,
  containerWidth: number,
  gapPx = MEDIA_GRID_GAP_PX,
  columns = MEDIA_GRID_COLUMNS
): number {
  if (tileCount <= 0 || containerWidth <= 0 || columns <= 0) return 0;
  const rows = Math.ceil(tileCount / columns);
  const tileSize = Math.max(0, (containerWidth - gapPx * (columns - 1)) / columns);
  return rows * tileSize + Math.max(0, rows - 1) * gapPx;
}

/**
 * Compute visible tile range for a 3-column square grid inside its scroll container using
 * pure geometry (O(1), single `getBoundingClientRect` pair — zero per-tile DOM reads!).
 */
export function measureMediaGridViewport(
  gridElement: HTMLElement | null,
  totalTiles: number,
  gapPx = MEDIA_GRID_GAP_PX,
  columns = MEDIA_GRID_COLUMNS
): MediaGridViewportWindow | null {
  if (!gridElement || totalTiles <= 0 || gridElement.getClientRects().length === 0) {
    return null;
  }
  const scroller = gridElement.closest(".overflow-y-auto") as HTMLElement | null;
  if (!scroller) return null;
  if (scroller.scrollTop <= 4) {
    return { scrolledDown: false, firstVisibleIndex: 0, lastVisibleIndex: 0 };
  }
  const gridRect = gridElement.getBoundingClientRect();
  const scrollRect = scroller.getBoundingClientRect();
  if (gridRect.width <= 0 || scrollRect.height <= 0) return null;

  const tileSize = (gridRect.width - gapPx * (columns - 1)) / columns;
  const rowStride = tileSize + gapPx;
  if (rowStride <= 0) return null;

  const offsetTop = scrollRect.top - gridRect.top;
  const offsetBottom = scrollRect.bottom - gridRect.top;
  const firstRow = Math.max(0, Math.floor(offsetTop / rowStride));
  const lastRow = Math.max(firstRow, Math.floor(Math.max(0, offsetBottom) / rowStride));
  const firstVisibleIndex = Math.min(totalTiles - 1, firstRow * columns);
  const lastVisibleIndex = Math.min(totalTiles - 1, (lastRow + 1) * columns - 1);
  const scrolledDown = firstVisibleIndex > 0 || (scroller.scrollTop > 50 && offsetTop > 1);
  return { scrolledDown, firstVisibleIndex, lastVisibleIndex };
}

/**
 * Keep a scrolled media grid stationary when asynchronous updates (late repost targets
 * or out-of-order relay arrivals) would otherwise insert tiles above/inside the viewport
 * and shift every row and column. Pure bottom appends skip DOM measurement entirely.
 */
export function stabilizeMediaGridTiles<T extends { event: { id: string } }>(options: {
  previous: readonly T[];
  candidate: readonly T[];
  measureViewport: () => MediaGridViewportWindow | null;
}): T[] {
  const { previous, candidate, measureViewport } = options;
  if (previous.length === 0 || candidate.length === 0) {
    return [...candidate];
  }
  const isPureBottomAppend =
    candidate.length >= previous.length &&
    previous.every((entry, idx) => candidate[idx]?.event.id === entry.event.id);
  if (isPureBottomAppend) {
    return [...candidate];
  }

  const viewport = measureViewport();
  if (!viewport?.scrolledDown) {
    return [...candidate];
  }

  const candidateIndexById = new Map<string, number>();
  for (let i = 0; i < candidate.length; i++) {
    candidateIndexById.set(candidate[i]!.event.id, i);
  }

  const visibleStart = Math.max(0, Math.min(viewport.firstVisibleIndex, previous.length - 1));
  const visibleEnd = Math.max(visibleStart, Math.min(viewport.lastVisibleIndex, previous.length - 1));
  let hasSurvivingVisibleTile = false;
  for (let i = visibleStart; i <= visibleEnd; i++) {
    if (candidateIndexById.has(previous[i]!.event.id)) {
      hasSurvivingVisibleTile = true;
      break;
    }
  }
  if (!hasSurvivingVisibleTile) {
    return [...candidate];
  }

  const protectedEnd = visibleEnd + 1;
  const keptPrefix: T[] = [];
  const keptIds = new Set<string>();
  let highestProtectedCandidateIndex = -1;
  for (let i = 0; i < protectedEnd; i++) {
    const id = previous[i]!.event.id;
    const candIdx = candidateIndexById.get(id);
    if (candIdx === undefined) continue;
    keptPrefix.push(candidate[candIdx]!);
    keptIds.add(id);
    if (candIdx > highestProtectedCandidateIndex) {
      highestProtectedCandidateIndex = candIdx;
    }
  }

  const tail: T[] = [];
  for (let i = highestProtectedCandidateIndex + 1; i < candidate.length; i++) {
    const entry = candidate[i]!;
    if (!keptIds.has(entry.event.id)) {
      tail.push(entry);
    }
  }
  return [...keptPrefix, ...tail];
}
