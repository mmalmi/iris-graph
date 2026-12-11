<script lang="ts">
  import { blurhashToDataUrl, selectModalImagePlaceholder } from "../utils/blurhash";
  import {
    getCachedHashtreeObjectUrl,
    loadHashtreeObjectUrl,
  } from "../utils/hashtreeMedia";
  import type { MediaModalItem } from "../utils/mediaModal";
  import { appSettings } from "../utils/stores";
  import { videoAutoplay } from "../utils/videoAutoplay";
  import ProxyImg from "./ProxyImg.svelte";

  interface Props {
    item: MediaModalItem;
    active: boolean;
  }

  let { item, active }: Props = $props();

  let imageError = $state(false);
  let fullLoaded = $state(false);
  let videoEl = $state<HTMLVideoElement | null>(null);
  let audioEl = $state<HTMLAudioElement | null>(null);
  let hashtreeUrl = $state("");
  let hashtreeLoading = $state(false);
  let hashtreeError = $state<string | null>(null);

  const effectiveUrl = $derived(item.isHashtree ? hashtreeUrl : item.url);

  const placeholder = $derived(
    item.kind === "image" && !item.isHashtree
      ? selectModalImagePlaceholder({
          url: item.url,
          blurhash: item.blurhash,
          width: item.width,
          height: item.height,
        })
      : null
  );

  const videoPoster = $derived(
    item.kind === "video" && item.blurhash
      ? (blurhashToDataUrl(item.blurhash, item.width, item.height) ?? undefined)
      : undefined
  );

  $effect(() => {
    const _url = item.url;
    const isHt = Boolean(item.isHashtree);
    imageError = false;
    fullLoaded = false;
    hashtreeError = null;

    if (!isHt) {
      hashtreeUrl = "";
      hashtreeLoading = false;
      return;
    }

    const cached = getCachedHashtreeObjectUrl(_url);
    if (cached) {
      hashtreeUrl = cached.url;
      hashtreeLoading = false;
      return;
    }

    hashtreeUrl = "";
    if (!active) {
      hashtreeLoading = false;
      return;
    }

    let cancelled = false;
    hashtreeLoading = true;
    void loadHashtreeObjectUrl(_url)
      .then((res) => {
        if (cancelled) return;
        hashtreeUrl = res.url;
        hashtreeLoading = false;
      })
      .catch((err) => {
        if (cancelled) return;
        hashtreeError = err instanceof Error ? err.message : "Could not load attachment";
        hashtreeLoading = false;
      });

    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    if (!active) {
      videoEl?.pause();
      audioEl?.pause();
    }
  });

  const showPlaceholder = $derived(!fullLoaded && placeholder !== null);
  const placeholderFrameStyle = $derived(
    showPlaceholder && placeholder?.aspectRatio
      ? `aspect-ratio:${placeholder.aspectRatio};width:min(90vw, calc(86vh * ${placeholder.aspectRatio.toFixed(4)}));max-height:86vh`
      : undefined
  );
</script>

{#if item.kind === "youtube"}
  <div
    data-testid={active ? "media-modal-youtube" : undefined}
    class="relative aspect-video w-[min(92vw,960px)] max-h-[84vh] overflow-hidden rounded-xl bg-black border border-slate-700/60 shadow-2xl"
  >
    {#if active && item.embedUrl}
      {#key item.embedUrl}
        <iframe
          src={item.embedUrl}
          title={item.alt ?? item.label ?? "YouTube video"}
          referrerpolicy="strict-origin-when-cross-origin"
          sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
          allowfullscreen
          class="w-full h-full border-0 block"
        ></iframe>
      {/key}
    {/if}
  </div>
{:else if item.kind === "audio"}
  <div
    data-testid={active ? "media-modal-audio" : undefined}
    class="flex w-[min(90vw,460px)] flex-col gap-3 rounded-2xl bg-slate-900/95 border border-slate-700/65 px-5 py-4 shadow-2xl"
  >
    <div class="flex items-center gap-2.5 text-sm font-medium text-slate-100 min-w-0">
      <svg viewBox="0 0 20 20" fill="currentColor" class="w-5 h-5 text-violet-300 shrink-0" aria-hidden="true">
        <path d="M10.5 3.75a.75.75 0 0 0-1.264-.546L5.203 7H2.667a.75.75 0 0 0-.7.48A6.985 6.985 0 0 0 1.5 10c0 .887.165 1.737.468 2.52.111.29.39.48.7.48h2.535l4.033 3.796a.75.75 0 0 0 1.264-.546V3.75Z" />
        <path d="M14.432 5.468a.75.75 0 1 0-1.06 1.06 5.25 5.25 0 0 1 0 7.425.75.75 0 1 0 1.06 1.06 6.75 6.75 0 0 0 0-9.545Z" />
      </svg>
      <span class="truncate">{item.alt ?? item.filename ?? "Audio"}</span>
    </div>
    {#if item.isHashtree && !effectiveUrl}
      <div class="text-xs text-slate-400">
        {hashtreeError || (hashtreeLoading ? "Loading audio…" : "Preparing audio…")}
      </div>
    {:else}
      <!-- svelte-ignore a11y_media_has_caption -->
      <audio
        bind:this={audioEl}
        src={effectiveUrl}
        controls
        autoplay={active}
        preload={active ? "auto" : "metadata"}
        class="block w-full [color-scheme:dark]"
      ></audio>
    {/if}
  </div>
{:else if item.kind === "video"}
  {#if item.isHashtree && !effectiveUrl}
    <div
      class="flex flex-col items-center justify-center gap-2 rounded-2xl bg-slate-900/90 border border-slate-700/60 px-6 py-5 text-sm text-slate-300"
    >
      <span>{hashtreeError || (hashtreeLoading ? "Loading video…" : "Preparing video…")}</span>
    </div>
  {:else}
    <!-- svelte-ignore a11y_media_has_caption -->
    <video
      bind:this={videoEl}
      data-testid={active ? "media-modal-video" : undefined}
      src={effectiveUrl}
      poster={videoPoster}
      controls
      loop
      playsinline
      preload="none"
      use:videoAutoplay={{
        enabled: $appSettings.autoplayVideos,
        active,
        muted: false,
      }}
      class="block max-h-[86vh] max-w-full object-contain rounded-lg bg-black"
    ></video>
  {/if}
{:else if imageError || (item.isHashtree && hashtreeError)}
  <div
    class="flex flex-col items-center justify-center gap-2 rounded-2xl bg-slate-900/90 border border-slate-700/60 px-6 py-5 text-sm text-slate-300"
  >
    <span>{hashtreeError || "Could not load image"}</span>
    {#if !item.isHashtree}
      <a
        href={item.url}
        target="_blank"
        rel="noopener noreferrer"
        class="text-xs font-medium text-violet-300 hover:text-violet-200 underline"
      >
        Open original URL
      </a>
    {/if}
  </div>
{:else if item.isHashtree && !effectiveUrl}
  <div
    class="flex items-center justify-center rounded-2xl bg-slate-900/90 border border-slate-700/60 px-6 py-5 text-sm text-slate-300"
  >
    <span>Loading image…</span>
  </div>
{:else}
  <div
    data-testid={active ? "media-modal-image" : undefined}
    style={placeholderFrameStyle}
    class="relative inline-flex max-w-full max-h-[86vh] items-center justify-center overflow-hidden bg-transparent"
  >
    {#if showPlaceholder && placeholder}
      <img
        data-testid={active ? "media-modal-placeholder" : undefined}
        data-placeholder-kind={placeholder.kind}
        src={placeholder.src}
        alt=""
        aria-hidden="true"
        draggable={false}
        class={`block w-full h-full object-cover select-none pointer-events-none ${
          placeholder.kind === "thumbnail" ? "blur-md scale-[1.03]" : "scale-[1.02]"
        }`}
      />
    {/if}
    <ProxyImg
      src={effectiveUrl}
      alt={item.alt ?? item.filename ?? ""}
      loading="eager"
      draggable={false}
      onLoad={() => {
        fullLoaded = true;
      }}
      onError={() => {
        imageError = true;
      }}
      className={`${
        showPlaceholder
          ? "absolute inset-0 w-full h-full object-contain opacity-0"
          : "block max-h-[86vh] max-w-full object-contain opacity-100"
      } select-none transition-opacity duration-200`}
    />
  </div>
{/if}
