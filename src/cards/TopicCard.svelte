<script lang="ts" module>
  export interface TopicViewAuthor {
    pubKey: string;
    nodeIdx: number;
    name: string;
    nip05: string;
    picture?: string;
    distance: number;
    snippet: string;
    createdAt: number;
    eventId: string;
  }

  export interface TopicViewCluster {
    id: number;
    count: number;
    label: string;
    colorCss: string;
  }

  export interface TopicViewSummary {
    tag: string;
    loading: boolean;
    totalAuthors: number;
    topClusters: TopicViewCluster[];
    authors: TopicViewAuthor[];
  }
</script>

<script lang="ts">
  import { copyToClipboard } from "@iris/svelte-ui/clipboard";
  import Avatar from "../ui/Avatar.svelte";
  import CardHeader from "../ui/CardHeader.svelte";
  import UserName from "../ui/UserName.svelte";
  import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
  import { encodeTopicRoutePath } from "../utils/router";
  import { graphClient } from "../worker/graphClient";

  interface Props {
    tag: string;
    summary: TopicViewSummary | null;
    active?: boolean;
    onScrollEl?: (el: HTMLDivElement | null) => void;
    onBack?: () => void;
    onClose?: () => void;
    onFocusCluster?: (clusterId: number) => void;
    onSelectAuthorPost: (item: TopicViewAuthor) => void;
  }

  let {
    tag,
    summary = null,
    active = true,
    onScrollEl = undefined,
    onBack = undefined,
    onClose = undefined,
    onFocusCluster = undefined,
    onSelectAuthorPost,
  }: Props = $props();

  let localScrollEl = $state<HTMLDivElement | null>(null);
  let linkCopied = $state(false);
  let linkCopiedTimer: ReturnType<typeof setTimeout> | null = null;

  const isTouchDevice =
    typeof window !== "undefined" &&
    (window.matchMedia?.("(pointer: coarse)")?.matches || "ontouchstart" in window);

  const displaySummary = $derived<TopicViewSummary>(
    summary && summary.tag === tag
      ? summary
      : {
          tag,
          loading: true,
          totalAuthors: 0,
          topClusters: [],
          authors: [],
        }
  );

  $effect(() => {
    onScrollEl?.(localScrollEl);
    return () => {
      onScrollEl?.(null);
    };
  });

  $effect(() => {
    void tag;
    linkCopied = false;
    if (linkCopiedTimer) {
      clearTimeout(linkCopiedTimer);
      linkCopiedTimer = null;
    }
  });

  $effect(() => {
    return () => {
      if (linkCopiedTimer) {
        clearTimeout(linkCopiedTimer);
        linkCopiedTimer = null;
      }
    };
  });

  $effect(() => {
    if (!active || typeof document === "undefined") return;
    document.title = `#${tag} — Nostr Social Graph`;
  });

  function formatRelativeShort(tsSec: number): string {
    if (!tsSec) return "";
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - tsSec);
    if (diff < 60) return "now";
    if (diff < 3600) return `${Math.floor(diff / 60)}m`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
    return `${Math.floor(diff / 86400)}d`;
  }

  function buildTopicShareUrl(t: string): string {
    const routePath = encodeTopicRoutePath(t);
    if (typeof window === "undefined") return `https://graph.iris.to${routePath}`;
    const base = import.meta.env.BASE_URL || "/";
    return new URL(
      `${base.replace(/\/?$/, "/")}${routePath.replace(/^\//, "")}`,
      window.location.origin
    ).toString();
  }

  async function copyTopicLink(t: string) {
    const url = buildTopicShareUrl(t);
    if ((await copyToClipboard(url)) === "copied") {
      linkCopied = true;
      if (linkCopiedTimer) clearTimeout(linkCopiedTimer);
      linkCopiedTimer = setTimeout(() => {
        linkCopied = false;
        linkCopiedTimer = null;
      }, 1800);
    }
  }

  async function handleShareTopic(t: string) {
    const url = buildTopicShareUrl(t);
    const canNativeShare =
      isTouchDevice &&
      typeof navigator !== "undefined" &&
      typeof navigator.share === "function" &&
      (!navigator.canShare ||
        (() => {
          try {
            return navigator.canShare({ url });
          } catch {
            return false;
          }
        })());
    if (canNativeShare) {
      try {
        await navigator.share({
          title: `#${t} — Nostr Social Graph`,
          url,
        });
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
      }
    }
    await copyTopicLink(t);
  }
</script>

<div data-testid="topic-view-card" class="flex-1 min-h-0 flex flex-col">
  <CardHeader
    testId="topic-sticky-header"
    {onBack}
    {onClose}
    closeLabel="Clear topic view"
    closeTestId="close-topic-view-btn"
    onScrollTop={() => localScrollEl?.scrollTo({ top: 0, behavior: "smooth" })}
  >
    {#snippet title()}
      <span class="inline-flex items-center justify-center w-6 h-6 rounded-full bg-amber-400/20 text-amber-300 shrink-0">
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5" aria-hidden="true">
          <path d="M10.868 2.884c-.321-.772-1.415-.772-1.736 0l-1.83 4.401-4.753.381c-.833.067-1.171 1.107-.536 1.651l3.62 3.102-1.106 4.637c-.194.813.691 1.456 1.405 1.02L10 15.591l4.069 2.485c.713.436 1.598-.207 1.404-1.02l-1.106-4.637 3.62-3.102c.635-.544.297-1.584-.536-1.65l-4.752-.382-1.831-4.401z" />
        </svg>
      </span>
      <div class="min-w-0">
        <div class="text-sm font-semibold text-amber-100 leading-tight truncate">
          #{displaySummary.tag}
        </div>
        <div class="text-[11px] text-slate-400 leading-tight flex items-center gap-1.5">
          {#if displaySummary.loading}
            <span class="loading loading-spinner loading-xs text-amber-300"></span>
            <span>Finding authors ({displaySummary.totalAuthors})…</span>
          {:else}
            <span>{displaySummary.totalAuthors} authors in graph</span>
          {/if}
        </div>
      </div>
    {/snippet}

    {#snippet actions()}
      <button
        type="button"
        data-testid="share-topic-btn"
        onclick={() => void handleShareTopic(displaySummary.tag)}
        class={`inline-flex items-center justify-center gap-1 h-7 px-2.5 rounded-full text-xs font-medium border transition-colors cursor-pointer ${
          linkCopied
            ? "bg-emerald-500/20 border-emerald-400/45 text-emerald-200"
            : "bg-white/5 hover:bg-white/15 border-white/10 text-slate-200 hover:text-white"
        }`}
        title={`Copy link (${buildTopicShareUrl(displaySummary.tag)})`}
        aria-label={`Share #${displaySummary.tag}`}
      >
        {#if linkCopied}
          <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true">
            <path
              fill-rule="evenodd"
              d="M16.704 5.29a1 1 0 010 1.42l-7.5 7.5a1 1 0 01-1.414 0l-3.5-3.5a1 1 0 111.414-1.42L8.5 12.086l6.79-6.796a1 1 0 011.414 0z"
              clip-rule="evenodd"
            />
          </svg>
        {:else}
          <svg viewBox="0 0 24 24" fill="currentColor" class="w-3.5 h-3.5 opacity-85 shrink-0" aria-hidden="true">
            <path d="M12 2.58582L18.2071 8.79292L16.7929 10.2071L13 6.41424V16H11V6.41424L7.20711 10.2071L5.79289 8.79292L12 2.58582ZM3 18V14H5V18C5 18.5523 5.44772 19 6 19H18C18.5523 19 19 18.5523 19 18V14H21V18C21 19.6569 19.6569 21 18 21H6C4.34315 21 3 19.6569 3 18Z" />
          </svg>
        {/if}
        <span class="inline-grid">
          <span class={`col-start-1 row-start-1 ${linkCopied ? "invisible" : ""}`}>Share</span>
          <span class={`col-start-1 row-start-1 text-center ${linkCopied ? "" : "invisible"}`}>
            Copied
          </span>
        </span>
      </button>
    {/snippet}
  </CardHeader>

  {#if displaySummary.topClusters.length > 0}
    <div class="shrink-0 px-3.5 py-2 border-b border-white/10 flex flex-wrap gap-1.5">
      {#each displaySummary.topClusters as cl (cl.id)}
        <button
          type="button"
          onclick={() => onFocusCluster?.(cl.id)}
          class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-white/5 hover:bg-white/15 border border-white/10 text-[11px] text-slate-200 transition-colors cursor-pointer"
          title={`Zoom to ${cl.label}`}
        >
          <span class="w-2 h-2 rounded-full shrink-0" style:background-color={cl.colorCss}></span>
          <span class="truncate max-w-[140px]">{cl.label}</span>
          <span class="text-slate-400 tabular-nums">{cl.count}</span>
        </button>
      {/each}
    </div>
  {/if}

  <div
    bind:this={localScrollEl}
    data-testid="topic-scroll-body"
    class="flex-1 min-h-0 overflow-y-auto overscroll-contain px-2 py-1.5"
  >
    {#if displaySummary.authors.length === 0 && !displaySummary.loading}
      <div class="px-2 py-5 text-center text-xs text-slate-400">
        No recent posts matching #{displaySummary.tag} found among visible users.
      </div>
    {:else}
      {#each displaySummary.authors as item (item.pubKey)}
        <button
          type="button"
          onmouseenter={() => {
            setHoveredGraphUser(item.pubKey);
            graphClient.prefetchProfileCard(item.pubKey);
          }}
          onmouseleave={() => clearHoveredGraphUser(item.pubKey)}
          onclick={() => {
            clearHoveredGraphUser(item.pubKey);
            onSelectAuthorPost(item);
          }}
          class="w-full flex items-start gap-2.5 px-2 py-2 rounded-xl hover:bg-white/10 transition-colors text-left cursor-pointer"
        >
          <Avatar
            width={30}
            showBadge={false}
            pubKey={item.pubKey}
            name={item.name}
            nip05={item.nip05}
            picture={item.picture}
          />
          <div class="min-w-0 flex-1">
            <div class="flex items-center justify-between gap-2">
              <UserName
                pubKey={item.pubKey}
                name={item.name}
                nip05={item.nip05}
                className="text-xs font-medium text-slate-100 truncate"
              />
              {#if item.createdAt > 0}
                <span class="text-[10px] text-slate-400 shrink-0 tabular-nums">
                  {formatRelativeShort(item.createdAt)}
                </span>
              {/if}
            </div>
            {#if item.snippet}
              <p class="mt-0.5 text-[11px] text-slate-300/85 line-clamp-2 leading-snug break-words">
                {item.snippet}
              </p>
            {/if}
          </div>
        </button>
      {/each}
    {/if}
  </div>
</div>
