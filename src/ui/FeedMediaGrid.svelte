<script lang="ts">
  import type { NostrEvent } from "nostr-pubsub";
  import { untrack } from "svelte";
  import ProxyImg from "./ProxyImg.svelte";
  import { blurhashToDataUrl } from "../utils/blurhash";
  import {
    MEDIA_GRID_CHUNK_SIZE,
    MEDIA_GRID_GAP_PX,
    buildGridLightboxPayload,
    computeGridChunkHeight,
    groupMediaGridChunks,
    measureMediaGridViewport,
    projectMediaGridTiles,
    stabilizeMediaGridTiles,
    type MediaGridTile,
  } from "../utils/mediaGrid";
  import type { MediaModalItem } from "../utils/mediaModal";

  const CHUNK_PRELOAD_MARGIN_PX = 700;

  interface Props {
    items: readonly { key: string; event: NostrEvent }[];
    active?: boolean;
    resetKey?: string;
    onOpenMedia?: (items: MediaModalItem[], index: number) => void;
    onOpenThread?: (event: NostrEvent) => void;
  }

  let {
    items,
    active = true,
    resetKey = "",
    onOpenMedia = undefined,
    onOpenThread = undefined,
  }: Props = $props();

  let gridEl = $state<HTMLDivElement | null>(null);
  let gridWidth = $state(0);
  let stableTiles = $state<MediaGridTile[]>([]);
  let parkedChunks = $state<Set<number>>(new Set());
  let lastResetKey = "";

  let chunkObserver: IntersectionObserver | null = null;
  let observedRoot: Element | null = null;
  const observedChunkNodes = new Map<Element, number>();

  $effect(() => {
    const key = resetKey;
    if (key !== lastResetKey) {
      lastResetKey = key;
      stableTiles = [];
      parkedChunks = new Set();
    }
  });

  // Project and viewport-stabilize media tiles (pure bottom appends skip DOM reads completely).
  $effect(() => {
    const isAct = active;
    const rawItems = items;
    if (!isAct) return;
    const candidate = projectMediaGridTiles(rawItems);
    const prev = untrack(() => stableTiles);
    const next = stabilizeMediaGridTiles({
      previous: prev,
      candidate,
      measureViewport: () => measureMediaGridViewport(gridEl, prev.length),
    });
    stableTiles = next;
  });

  const chunks = $derived(groupMediaGridChunks(stableTiles, MEDIA_GRID_CHUNK_SIZE));

  // Track grid container width with a single ResizeObserver for exact parked chunk heights.
  $effect(() => {
    const el = gridEl;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const w = el.clientWidth;
      if (w > 0 && Math.abs(w - untrack(() => gridWidth)) > 0.5) {
        gridWidth = w;
      }
    };
    measure();
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      if (w > 0 && Math.abs(w - untrack(() => gridWidth)) > 0.5) {
        gridWidth = w;
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  });

  function ensureChunkObserver(root: Element | null): IntersectionObserver | null {
    if (typeof IntersectionObserver === "undefined") return null;
    if (chunkObserver && observedRoot !== root) {
      chunkObserver.disconnect();
      observedChunkNodes.clear();
      chunkObserver = null;
    }
    if (!chunkObserver) {
      observedRoot = root;
      chunkObserver = new IntersectionObserver(
        (entries) => {
          let nextSet: Set<number> | null = null;
          for (let i = 0; i < entries.length; i++) {
            const entry = entries[i]!;
            const idx = observedChunkNodes.get(entry.target);
            if (idx === undefined) continue;
            const current: Set<number> = nextSet ?? untrack(() => parkedChunks);
            if (entry.isIntersecting) {
              if (current.has(idx)) {
                nextSet ??= new Set(current);
                nextSet.delete(idx);
              }
            } else if (idx > 0 && !current.has(idx)) {
              nextSet ??= new Set(current);
              nextSet.add(idx);
            }
          }
          if (nextSet) {
            parkedChunks = nextSet;
          }
        },
        {
          root,
          rootMargin: `${CHUNK_PRELOAD_MARGIN_PX}px 0px`,
          threshold: 0,
        }
      );
    }
    return chunkObserver;
  }

  function observeChunk(node: HTMLElement, initialIndex: number) {
    let idx = initialIndex;
    let obs: IntersectionObserver | null = null;

    const attach = () => {
      const root = node.closest(".overflow-y-auto");
      obs = ensureChunkObserver(root instanceof Element ? root : null);
      if (!obs) {
        return;
      }
      observedChunkNodes.set(node, idx);
      obs.observe(node);
    };

    const detach = () => {
      if (obs) {
        obs.unobserve(node);
        observedChunkNodes.delete(node);
        obs = null;
      }
    };

    attach();
    return {
      update(nextIndex: number) {
        if (nextIndex === idx) return;
        detach();
        idx = nextIndex;
        attach();
      },
      destroy() {
        detach();
      },
    };
  }

  $effect(() => {
    return () => {
      chunkObserver?.disconnect();
      chunkObserver = null;
      observedRoot = null;
      observedChunkNodes.clear();
    };
  });

  function handleTileClick(globalTileIndex: number, tile: MediaGridTile) {
    if (onOpenMedia) {
      const payload = buildGridLightboxPayload(stableTiles, globalTileIndex);
      if (payload.items.length > 0) {
        onOpenMedia(payload.items, payload.index);
        return;
      }
    }
    onOpenThread?.(tile.event);
  }
</script>

<div
  bind:this={gridEl}
  data-testid="media-feed-grid"
  class="flex flex-col gap-[2px] rounded-xl overflow-hidden"
>
  {#each chunks as chunk (chunk.key)}
    {@const isMounted =
      !active
        ? chunk.index === 0
        : chunk.index === 0 ||
          !chunk.complete ||
          gridWidth <= 0 ||
          !parkedChunks.has(chunk.index)}
    {@const parkedHeight =
      !isMounted && gridWidth > 0
        ? computeGridChunkHeight(chunk.tiles.length, gridWidth, MEDIA_GRID_GAP_PX)
        : null}
    <div
      use:observeChunk={chunk.index}
      data-media-grid-chunk={chunk.index}
      data-parked={parkedHeight !== null ? "true" : "false"}
      style={parkedHeight !== null ? `height:${parkedHeight}px` : undefined}
      class={parkedHeight !== null ? "w-full bg-slate-900/35" : "grid grid-cols-3 gap-[2px]"}
    >
      {#if isMounted}
        {#each chunk.tiles as tile, localIdx (tile.key)}
          {@const globalIdx = chunk.startTileIndex + localIdx}
          {@const isVideo = tile.primary.kind === "video"}
          {@const isYouTube = tile.primary.kind === "youtube"}
          {@const isAudio = tile.primary.kind === "audio"}
          {@const isHashtreeImage = tile.primary.kind === "image" && Boolean(tile.primary.isHashtree)}
          {@const videoPoster =
            isVideo && tile.primary.blurhash
              ? blurhashToDataUrl(tile.primary.blurhash, tile.primary.width, tile.primary.height)
              : null}
          <button
            type="button"
            data-testid="media-feed-tile"
            data-post-id={tile.event.id.toLowerCase()}
            aria-label={isVideo
              ? "Open video"
              : isYouTube
                ? "Open YouTube video"
                : isAudio
                  ? "Open audio"
                  : tile.primary.alt || "Open image"}
            onclick={() => handleTileClick(globalIdx, tile)}
            class="group relative aspect-square min-w-0 w-full overflow-hidden bg-slate-900/75 p-0 border-0 text-left cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400"
          >
            {#if isVideo}
              {#if videoPoster}
                <img
                  src={videoPoster}
                  alt=""
                  aria-hidden="true"
                  class="w-full h-full object-cover block scale-[1.02]"
                />
              {:else}
                <div class="w-full h-full bg-gradient-to-br from-slate-800/90 to-slate-950/95"></div>
              {/if}
              <span
                data-testid="media-grid-video-badge"
                aria-hidden="true"
                class="absolute inset-0 grid place-items-center bg-black/20 group-hover:bg-black/30 transition-colors"
              >
                <span class="grid h-8 w-8 place-items-center rounded-full bg-black/60 text-white shadow">
                  <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4 translate-x-[1px]">
                    <path d="M6.3 2.84A1.5 1.5 0 0 0 4 4.11v11.78a1.5 1.5 0 0 0 2.3 1.27l9.344-5.891a1.5 1.5 0 0 0 0-2.538L6.3 2.841Z" />
                  </svg>
                </span>
              </span>
            {:else if isYouTube}
              <div class="w-full h-full bg-gradient-to-br from-rose-950/80 via-slate-900/95 to-slate-950"></div>
              <span
                data-testid="media-grid-youtube-badge"
                aria-hidden="true"
                class="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/15 group-hover:bg-black/25 transition-colors"
              >
                <span class="grid h-8 w-8 place-items-center rounded-full bg-rose-600/90 text-white shadow">
                  <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4 translate-x-[1px]">
                    <path d="M6.3 2.84A1.5 1.5 0 0 0 4 4.11v11.78a1.5 1.5 0 0 0 2.3 1.27l9.344-5.891a1.5 1.5 0 0 0 0-2.538L6.3 2.841Z" />
                  </svg>
                </span>
                <span class="text-[9.5px] font-semibold text-slate-200/90 tracking-tight">YouTube</span>
              </span>
            {:else if isAudio}
              <div class="w-full h-full bg-gradient-to-br from-violet-950/75 via-slate-900/95 to-slate-950"></div>
              <span
                data-testid="media-grid-audio-badge"
                aria-hidden="true"
                class="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/15 group-hover:bg-black/25 transition-colors"
              >
                <span class="grid h-8 w-8 place-items-center rounded-full bg-violet-500/80 text-white shadow">
                  <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4">
                    <path d="M10.5 3.75a.75.75 0 0 0-1.264-.546L5.203 7H2.667a.75.75 0 0 0-.7.48A6.985 6.985 0 0 0 1.5 10c0 .887.165 1.737.468 2.52.111.29.39.48.7.48h2.535l4.033 3.796a.75.75 0 0 0 1.264-.546V3.75Z" />
                    <path d="M14.432 5.468a.75.75 0 1 0-1.06 1.06 5.25 5.25 0 0 1 0 7.425.75.75 0 1 0 1.06 1.06 6.75 6.75 0 0 0 0-9.545Z" />
                  </svg>
                </span>
                <span class="text-[9.5px] font-semibold text-slate-200/90 tracking-tight">Audio</span>
              </span>
            {:else if isHashtreeImage}
              <div class="w-full h-full bg-gradient-to-br from-slate-800/90 to-slate-950/95 grid place-items-center text-[10px] font-medium text-slate-300 px-2 text-center">
                <span class="truncate max-w-full">{tile.primary.filename ?? "Image"}</span>
              </div>
            {:else}
              <ProxyImg
                src={tile.primary.url}
                width={256}
                square={true}
                loading={chunk.index === 0 ? "eager" : "lazy"}
                decoding="async"
                blurhash={tile.primary.blurhash}
                mediaWidth={tile.primary.width}
                mediaHeight={tile.primary.height}
                alt={tile.primary.alt ?? ""}
                className="w-full h-full object-cover block transition-opacity duration-150 group-hover:opacity-85"
              />
            {/if}

            {#if tile.media.length > 1}
              <span
                aria-hidden="true"
                class="pointer-events-none absolute top-1 right-1 inline-flex items-center gap-0.5 rounded-full bg-black/65 px-1.5 py-0.5 text-[10px] font-semibold text-white tabular-nums"
              >
                <svg viewBox="0 0 20 20" fill="currentColor" class="w-2.5 h-2.5">
                  <path d="M2 4.5A2.5 2.5 0 0 1 4.5 2h7A2.5 2.5 0 0 1 14 4.5v7a2.5 2.5 0 0 1-2.5 2.5h-7A2.5 2.5 0 0 1 2 11.5v-7Z" />
                  <path d="M15.5 6.5v5a4 4 0 0 1-4 4h-5v.5A2 2 0 0 0 8.5 18h7a2.5 2.5 0 0 0 2.5-2.5v-7a2 2 0 0 0-2-2h-.5Z" />
                </svg>
                <span>{tile.media.length}</span>
              </span>
            {/if}
          </button>
        {/each}
      {/if}
    </div>
  {/each}
</div>
