<script lang="ts">
  import ProxyImg from "./ProxyImg.svelte";
  import { blurhashToDataUrl } from "../utils/blurhash";
  import { resolveStableMediaAspectRatio } from "../utils/feedStability";
  import {
    getCachedHashtreeObjectUrl,
    loadHashtreeObjectUrl,
    sanitizeDownloadFilename,
  } from "../utils/hashtreeMedia";
  import { mediaModalOpen, type MediaModalItem } from "../utils/mediaModal";
  import type { NoteMedia } from "../utils/noteParser";
  import { appSettings } from "../utils/stores";
  import { videoAutoplay } from "../utils/videoAutoplay";

  interface Props {
    media: readonly NoteMedia[];
    onOpenMedia?: (items: MediaModalItem[], index: number) => void;
    active?: boolean;
    compact?: boolean;
    large?: boolean;
    sensitiveWarning?: string | null;
    eventId?: string;
    className?: string;
    imageTestId?: string;
    videoExpandTestId?: string;
  }

  let {
    media,
    onOpenMedia = undefined,
    active = true,
    compact = false,
    large = false,
    sensitiveWarning = null,
    eventId = "",
    className = "",
    imageTestId = "post-media-image",
    videoExpandTestId = "post-media-video-expand",
  }: Props = $props();

  const maxHeightClass = $derived(compact ? "max-h-36" : large ? "max-h-72" : "max-h-52");
  const thumbWidth = $derived(compact ? 240 : large ? 480 : 320);
  const videoActive = $derived(active && !$mediaModalOpen);

  let revealedKey = $state<string | null>(null);
  let resolvedHashtree = $state<Record<string, string>>({});
  let hashtreeLoading = $state<Record<string, boolean>>({});
  let hashtreeErrors = $state<Record<string, string>>({});

  const revealScope = $derived(eventId || media.map((m) => m.url).join("|"));
  const isSensitiveGated = $derived(Boolean(sensitiveWarning) && revealedKey !== revealScope);

  const visualMedia = $derived(
    media.filter(
      (item): item is Extract<NoteMedia, { kind: "image" | "video" }> =>
        item.kind === "image" || item.kind === "video"
    )
  );
  const blockMedia = $derived(
    media.filter(
      (item): item is Extract<NoteMedia, { kind: "youtube" | "audio" | "file" }> =>
        item.kind === "youtube" || item.kind === "audio" || item.kind === "file"
    )
  );

  // Auto-resolve Hashtree image embeds when card is active & un-gated.
  $effect(() => {
    if (!active || isSensitiveGated) return;
    for (const item of media) {
      if (item.kind !== "image" || !item.isHashtree) continue;
      if (resolvedHashtree[item.url] || hashtreeLoading[item.url] || hashtreeErrors[item.url]) {
        continue;
      }
      const cached = getCachedHashtreeObjectUrl(item.url);
      if (cached) {
        resolvedHashtree = { ...resolvedHashtree, [item.url]: cached.url };
        continue;
      }
      void ensureHashtreeLoaded(item.url);
    }
  });

  async function ensureHashtreeLoaded(rawUrl: string): Promise<string> {
    const existing = resolvedHashtree[rawUrl] || getCachedHashtreeObjectUrl(rawUrl)?.url;
    if (existing) {
      if (!resolvedHashtree[rawUrl]) {
        resolvedHashtree = { ...resolvedHashtree, [rawUrl]: existing };
      }
      return existing;
    }
    if (hashtreeLoading[rawUrl]) return "";
    hashtreeLoading = { ...hashtreeLoading, [rawUrl]: true };
    if (hashtreeErrors[rawUrl]) {
      const nextErr = { ...hashtreeErrors };
      delete nextErr[rawUrl];
      hashtreeErrors = nextErr;
    }
    try {
      const res = await loadHashtreeObjectUrl(rawUrl);
      resolvedHashtree = { ...resolvedHashtree, [rawUrl]: res.url };
      return res.url;
    } catch (err) {
      hashtreeErrors = {
        ...hashtreeErrors,
        [rawUrl]: err instanceof Error ? err.message : "Could not load attachment",
      };
      return "";
    } finally {
      const nextLoad = { ...hashtreeLoading };
      delete nextLoad[rawUrl];
      hashtreeLoading = nextLoad;
    }
  }

  async function handleFileDownload(item: Extract<NoteMedia, { kind: "file" }>) {
    const href = await ensureHashtreeLoaded(item.url);
    if (!href) return;
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = sanitizeDownloadFilename(item.filename);
    anchor.rel = "noreferrer noopener";
    anchor.click();
  }

  function toModalItem(m: NoteMedia): MediaModalItem | null {
    if (m.kind === "file") return null;
    if (m.kind === "youtube") {
      return {
        kind: "youtube",
        url: m.url,
        embedUrl: m.embedUrl,
        label: m.label,
        alt: m.alt,
      };
    }
    return {
      kind: m.kind,
      url: m.url,
      alt: m.alt,
      blurhash: m.blurhash,
      width: m.width,
      height: m.height,
      isHashtree: m.isHashtree,
      filename: m.filename,
    };
  }

  function openMediaByUrl(targetUrl: string) {
    if (!onOpenMedia) return;
    const modalItems: MediaModalItem[] = [];
    let targetIdx = 0;
    for (const m of media) {
      const converted = toModalItem(m);
      if (!converted) continue;
      if (m.url === targetUrl) targetIdx = modalItems.length;
      modalItems.push(converted);
    }
    if (modalItems.length > 0) {
      onOpenMedia(modalItems, targetIdx);
    }
  }
</script>

{#if media.length > 0}
  <div class={`flex flex-col gap-1.5 ${className}`.trim()}>
    {#if isSensitiveGated}
      <button
        type="button"
        data-note-no-thread-nav
        data-testid="sensitive-media-gate"
        onclick={(e) => {
          e.stopPropagation();
          revealedKey = revealScope;
        }}
        aria-label={`Reveal media: ${sensitiveWarning}`}
        class="flex min-h-[84px] w-full flex-col items-center justify-center gap-1 rounded-xl bg-slate-900/85 hover:bg-slate-800/90 border border-slate-700/65 px-4 py-3 text-center transition-colors cursor-pointer"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4 text-slate-300" aria-hidden="true">
          <path
            fill-rule="evenodd"
            d="M3.28 2.22a.75.75 0 0 0-1.06 1.06l14.5 14.5a.75.75 0 1 0 1.06-1.06l-1.745-1.745a10.029 10.029 0 0 0 3.3-4.38 1.651 1.651 0 0 0 0-1.185A10.004 10.004 0 0 0 9.999 3a9.956 9.956 0 0 0-4.744 1.194L3.28 2.22ZM7.752 6.69l1.092 1.092a2.5 2.5 0 0 1 3.374 3.373l1.091 1.092a4 4 0 0 0-5.557-5.557Z"
            clip-rule="evenodd"
          />
          <path d="M10.748 13.93l2.523 2.523a9.987 9.987 0 0 1-3.27.547c-4.258 0-7.894-2.66-9.337-6.41a1.651 1.651 0 0 1 0-1.186A10.007 10.007 0 0 1 2.839 6.02L6.07 9.252a4 4 0 0 0 4.678 4.678Z" />
        </svg>
        <span class="text-xs font-semibold text-slate-100">{sensitiveWarning}</span>
        <span class="text-[11px] text-slate-400">Click to reveal</span>
      </button>
    {:else}
      {#if visualMedia.length > 0}
        <div class={`grid gap-1.5 ${visualMedia.length > 1 ? "grid-cols-2" : "grid-cols-1"}`}>
          {#each visualMedia as item (item.url)}
            {#if item.kind === "image"}
              {@const aspect = resolveStableMediaAspectRatio({
                width: item.width,
                height: item.height,
                isGrid: visualMedia.length > 1,
              })}
              {@const imgSrc = item.isHashtree ? resolvedHashtree[item.url] ?? "" : item.url}
              {#if onOpenMedia}
                <button
                  type="button"
                  data-testid={imageTestId}
                  aria-label="Open image"
                  onclick={() => openMediaByUrl(item.url)}
                  style={`aspect-ratio:${aspect}`}
                  class={`block w-full ${maxHeightClass} overflow-hidden rounded-lg bg-slate-900/60 border border-slate-700/50 cursor-zoom-in p-0 text-left hover:border-slate-500/70 transition-colors`}
                >
                  {#if item.isHashtree && !imgSrc}
                    <div class="w-full h-full grid place-items-center px-3 text-[11px] text-slate-400">
                      {#if hashtreeErrors[item.url]}
                        <span class="text-rose-300 text-center">{hashtreeErrors[item.url]}</span>
                      {:else}
                        <span class="delayed-loading">Loading image…</span>
                      {/if}
                    </div>
                  {:else}
                    <ProxyImg
                      src={imgSrc}
                      width={thumbWidth}
                      square={false}
                      blurhash={item.blurhash}
                      mediaWidth={item.width}
                      mediaHeight={item.height}
                      alt={item.alt ?? item.filename ?? ""}
                      className="w-full h-full object-cover block"
                    />
                  {/if}
                </button>
              {:else}
                <a
                  href={imgSrc || undefined}
                  target={item.isHashtree ? undefined : "_blank"}
                  download={item.isHashtree ? sanitizeDownloadFilename(item.filename) : undefined}
                  rel="noopener noreferrer"
                  style={`aspect-ratio:${aspect}`}
                  class={`block w-full ${maxHeightClass} overflow-hidden rounded-lg bg-slate-900/60 border border-slate-700/50`}
                >
                  {#if item.isHashtree && !imgSrc}
                    <div class="w-full h-full grid place-items-center px-3 text-[11px] text-slate-400">
                      {hashtreeErrors[item.url] || "Loading image…"}
                    </div>
                  {:else}
                    <ProxyImg
                      src={imgSrc}
                      width={thumbWidth}
                      square={false}
                      blurhash={item.blurhash}
                      mediaWidth={item.width}
                      mediaHeight={item.height}
                      alt={item.alt ?? item.filename ?? ""}
                      className="w-full h-full object-cover block"
                    />
                  {/if}
                </a>
              {/if}
            {:else}
              {@const poster = item.blurhash
                ? (blurhashToDataUrl(item.blurhash, item.width, item.height) ?? undefined)
                : undefined}
              {@const videoSrc = item.isHashtree ? resolvedHashtree[item.url] ?? "" : item.url}
              {#if item.isHashtree && !videoSrc}
                <button
                  type="button"
                  data-note-no-thread-nav
                  data-testid="note-hashtree-video-load"
                  onclick={() => (onOpenMedia ? openMediaByUrl(item.url) : void ensureHashtreeLoaded(item.url))}
                  class={`relative aspect-video ${maxHeightClass} w-full flex flex-col items-center justify-center gap-1 rounded-lg bg-slate-900/75 hover:bg-slate-800/85 border border-slate-700/55 px-3 text-center transition-colors cursor-pointer`}
                >
                  <svg viewBox="0 0 20 20" fill="currentColor" class="w-6 h-6 text-violet-300" aria-hidden="true">
                    <path d="M6.3 2.84A1.5 1.5 0 0 0 4 4.11v11.78a1.5 1.5 0 0 0 2.3 1.27l9.344-5.891a1.5 1.5 0 0 0 0-2.538L6.3 2.841Z" />
                  </svg>
                  <span class="text-[11px] font-medium text-slate-200 truncate max-w-full">
                    {item.filename ?? "Hashtree video"}
                  </span>
                  <span class="text-[10px] text-slate-400">
                    {hashtreeLoading[item.url]
                      ? "Loading…"
                      : hashtreeErrors[item.url] || "Click to load video"}
                  </span>
                </button>
              {:else}
                <div
                  class={`relative aspect-video ${maxHeightClass} w-full overflow-hidden rounded-lg bg-black/50 border border-slate-700/50`}
                >
                  <!-- svelte-ignore a11y_media_has_caption -->
                  <video
                    src={videoSrc}
                    {poster}
                    controls
                    loop
                    playsinline
                    preload="none"
                    use:videoAutoplay={{
                      enabled: $appSettings.autoplayVideos,
                      active: videoActive,
                      muted: true,
                    }}
                    class="w-full h-full object-cover"
                  ></video>
                  {#if onOpenMedia}
                    <button
                      type="button"
                      data-testid={videoExpandTestId}
                      aria-label="Open video in media viewer"
                      title="Open in media viewer"
                      onclick={(e) => {
                        const vid = (e.currentTarget as HTMLElement).parentElement?.querySelector("video");
                        vid?.pause();
                        openMediaByUrl(item.url);
                      }}
                      class={`absolute ${compact ? "top-1.5 right-1.5 w-6 h-6" : "top-2 right-2 w-7 h-7"} inline-flex items-center justify-center rounded-full bg-black/60 hover:bg-black/80 text-white border border-white/15 transition-colors cursor-pointer`}
                    >
                      <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5" aria-hidden="true">
                        <path d="M13.28 7.78l3.22-3.22v2.69a.75.75 0 001.5 0v-4.5a.75.75 0 00-.75-.75h-4.5a.75.75 0 000 1.5h2.69l-3.22 3.22a.75.75 0 001.06 1.06zM2 17.25v-4.5a.75.75 0 011.5 0v2.69l3.22-3.22a.75.75 0 011.06 1.06L4.56 16.5h2.69a.75.75 0 010 1.5h-4.5a.747.747 0 01-.75-.75z" />
                      </svg>
                    </button>
                  {/if}
                </div>
              {/if}
            {/if}
          {/each}
        </div>
      {/if}

      {#each blockMedia as item (item.url)}
        {#if item.kind === "youtube"}
          <div
            data-note-no-thread-nav
            data-testid="note-youtube-embed"
            class={`relative aspect-video ${compact ? "max-h-40" : "max-h-56"} w-full overflow-hidden rounded-lg bg-black/60 border border-slate-700/55`}
          >
            {#if active}
              {#key item.embedUrl}
                <iframe
                  src={item.embedUrl}
                  title={item.alt ?? item.label}
                  loading="lazy"
                  referrerpolicy="strict-origin-when-cross-origin"
                  sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  allowfullscreen
                  class="w-full h-full border-0 block"
                ></iframe>
              {/key}
            {/if}
            {#if onOpenMedia}
              <button
                type="button"
                data-testid="post-media-youtube-expand"
                aria-label="Open YouTube video in media viewer"
                title="Open in media viewer"
                onclick={(e) => {
                  e.stopPropagation();
                  openMediaByUrl(item.url);
                }}
                class={`absolute ${compact ? "top-1.5 right-1.5 w-6 h-6" : "top-2 right-2 w-7 h-7"} inline-flex items-center justify-center rounded-full bg-black/65 hover:bg-black/85 text-white border border-white/15 transition-colors cursor-pointer`}
              >
                <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5" aria-hidden="true">
                  <path d="M13.28 7.78l3.22-3.22v2.69a.75.75 0 001.5 0v-4.5a.75.75 0 00-.75-.75h-4.5a.75.75 0 000 1.5h2.69l-3.22 3.22a.75.75 0 001.06 1.06zM2 17.25v-4.5a.75.75 0 011.5 0v2.69l3.22-3.22a.75.75 0 011.06 1.06L4.56 16.5h2.69a.75.75 0 010 1.5h-4.5a.747.747 0 01-.75-.75z" />
                </svg>
              </button>
            {/if}
          </div>
        {:else if item.kind === "audio"}
          {@const audioSrc = item.isHashtree ? resolvedHashtree[item.url] ?? "" : item.url}
          {#if item.isHashtree && !audioSrc}
            <button
              type="button"
              data-note-no-thread-nav
              data-testid="note-audio-embed"
              onclick={() => void ensureHashtreeLoaded(item.url)}
              class="flex w-full items-center gap-2.5 rounded-lg bg-slate-900/75 hover:bg-slate-800/85 border border-slate-700/55 px-3 py-2 text-left transition-colors cursor-pointer"
            >
              <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4 text-violet-300 shrink-0" aria-hidden="true">
                <path d="M10.5 3.75a.75.75 0 0 0-1.264-.546L5.203 7H2.667a.75.75 0 0 0-.7.48A6.985 6.985 0 0 0 1.5 10c0 .887.165 1.737.468 2.52.111.29.39.48.7.48h2.535l4.033 3.796a.75.75 0 0 0 1.264-.546V3.75Z" />
                <path d="M14.432 5.468a.75.75 0 1 0-1.06 1.06 5.25 5.25 0 0 1 0 7.425.75.75 0 1 0 1.06 1.06 6.75 6.75 0 0 0 0-9.545Z" />
              </svg>
              <span class="min-w-0 flex-1">
                <span class="block text-[10.5px] text-slate-400">
                  {hashtreeLoading[item.url]
                    ? "Loading audio…"
                    : hashtreeErrors[item.url] || "Audio"}
                </span>
                <span class="block text-xs font-medium text-slate-100 truncate">
                  {item.filename ?? "Load audio"}
                </span>
              </span>
            </button>
          {:else}
            <div
              data-note-no-thread-nav
              data-testid="note-audio-embed"
              class="flex flex-col gap-1 rounded-lg bg-slate-900/70 border border-slate-700/55 px-2.5 py-2"
            >
              {#if item.filename || item.alt}
                <div class="text-[11px] text-slate-300 truncate">{item.alt ?? item.filename}</div>
              {/if}
              <!-- svelte-ignore a11y_media_has_caption -->
              <audio
                controls
                preload={active ? "metadata" : "none"}
                class="block w-full h-9 [color-scheme:dark]"
              >
                <source src={audioSrc} />
              </audio>
            </div>
          {/if}
        {:else if item.kind === "file"}
          <button
            type="button"
            data-note-no-thread-nav
            data-testid="note-file-embed"
            onclick={() => void handleFileDownload(item)}
            class="flex w-full items-center gap-2.5 rounded-lg bg-slate-900/75 hover:bg-slate-800/85 border border-slate-700/55 px-3 py-2 text-left transition-colors cursor-pointer"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4 text-violet-300 shrink-0" aria-hidden="true">
              <path
                fill-rule="evenodd"
                d="M15.621 4.379a3 3 0 0 0-4.242 0l-7 7a3 3 0 0 0 4.241 4.243h.001l.497-.5a.75.75 0 0 1 1.064 1.057l-.498.501-.002.002a4.5 4.5 0 0 1-6.364-6.364l7-7a4.5 4.5 0 0 1 6.368 6.36l-3.455 3.553A2.625 2.625 0 1 1 9.52 9.52l3.45-3.451a.75.75 0 1 1 1.061 1.06l-3.45 3.451a1.125 1.125 0 0 0 1.587 1.595l3.454-3.553a3 3 0 0 0 0-4.242Z"
                clip-rule="evenodd"
              />
            </svg>
            <span class="min-w-0 flex-1">
              <span
                class={`block text-[10.5px] ${
                  hashtreeErrors[item.url] ? "text-rose-300" : "text-slate-400"
                }`}
              >
                {hashtreeLoading[item.url]
                  ? "Preparing download…"
                  : hashtreeErrors[item.url] || "Attachment"}
              </span>
              <span class="block text-xs font-medium text-slate-100 truncate">
                {item.filename}
              </span>
            </span>
          </button>
        {/if}
      {/each}
    {/if}
  </div>
{/if}
