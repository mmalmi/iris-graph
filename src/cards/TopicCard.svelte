<script lang="ts" module>
  import type { PostAuthorMeta } from "../utils/noteEngagementCache";

  export interface TopicViewAuthor {
    pubKey: string;
    nodeIdx: number;
    name: string;
    nip05: string;
    picture?: string;
    distance: number;
    mutualCount?: number;
    followerCount?: number;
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
    authorHints?: ReadonlyMap<string, PostAuthorMeta>;
  }
</script>

<script lang="ts">
  import type { NostrEvent } from "nostr-pubsub";
  import { copyToClipboard } from "@iris/svelte-ui/clipboard";
  import CardHeader from "../ui/CardHeader.svelte";
  import HorizontalAvatarStrip from "../ui/HorizontalAvatarStrip.svelte";
  import MediaModal from "../ui/MediaModal.svelte";
  import UserPostsFeed from "../ui/UserPostsFeed.svelte";
  import ZapModal, { type ZapModalTarget } from "../ui/ZapModal.svelte";
  import type { MediaModalItem } from "../utils/mediaModal";
  import { encodeTopicRoutePath } from "../utils/router";
  import { nextShuffleSeed, paginateRelationItems } from "../utils/seededShuffle";
  import type { RelationUserItem } from "../worker/protocol";

  interface Props {
    tag: string;
    summary: TopicViewSummary | null;
    active?: boolean;
    currentUser?: string;
    signedInPubKey?: string | null;
    canWrite?: boolean;
    viewerFollowedSet?: ReadonlySet<string>;
    viewerMutedSet?: ReadonlySet<string>;
    onToggleFollow?: (targetPubKey: string, shouldFollow: boolean) => void;
    onToggleMute?: (targetPubKey: string, shouldMute: boolean) => void;
    onLikePost?: (
      target: NostrEvent,
      content?: string,
      emojiTag?: string[]
    ) => Promise<NostrEvent | null>;
    onRepostPost?: (target: NostrEvent) => Promise<NostrEvent | null>;
    onReplyPost?: (target: NostrEvent, content: string) => Promise<NostrEvent | null>;
    onOpenThread?: (event: NostrEvent) => void;
    onRequireSignIn?: () => void;
    onScrollEl?: (el: HTMLDivElement | null) => void;
    onBack?: () => void;
    onClose?: () => void;
    onFocusCluster?: (clusterId: number) => void;
    onSelectUser?: (pubKey: string) => void;
    onSelectAuthorPost?: (item: TopicViewAuthor) => void;
  }

  let {
    tag,
    summary = null,
    active = true,
    currentUser = "",
    signedInPubKey = null,
    canWrite = false,
    viewerFollowedSet = undefined,
    viewerMutedSet = undefined,
    onToggleFollow = undefined,
    onToggleMute = undefined,
    onLikePost = undefined,
    onRepostPost = undefined,
    onReplyPost = undefined,
    onOpenThread = undefined,
    onRequireSignIn = undefined,
    onScrollEl = undefined,
    onBack = undefined,
    onClose = undefined,
    onFocusCluster = undefined,
    onSelectUser: _onSelectUser = undefined,
    onSelectAuthorPost: _onSelectAuthorPost = undefined,
  }: Props = $props();

  let localScrollEl = $state<HTMLDivElement | null>(null);
  let linkCopied = $state(false);
  let linkCopiedTimer: ReturnType<typeof setTimeout> | null = null;
  let shuffleSeed = $state(0);
  let mediaModal = $state<{ items: MediaModalItem[]; index: number } | null>(null);
  let zapTarget = $state<ZapModalTarget | null>(null);
  let lastPaidZap = $state<{ noteId: string; amountSats: number; seq: number } | null>(null);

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

  const topicPeople = $derived<RelationUserItem[]>(
    displaySummary.authors.map((a) => ({
      pubKey: a.pubKey,
      name: a.name,
      nip05: a.nip05 || undefined,
      picture: a.picture,
      distance: a.distance,
      followedByFriendsCount: a.mutualCount ?? 0,
      followerCount: a.followerCount ?? 0,
    }))
  );

  // Key changes when the tag, shuffle seed, or initial empty->non-empty transition occurs;
  // avoids snapping scroll back to 0 while the user is browsing as late topic matches stream in.
  const topicPeopleResetKey = $derived(
    `topic:${displaySummary.tag}:${topicPeople.length > 0 ? 1 : 0}:${shuffleSeed}`
  );

  const topicFeedKey = $derived(`topic:${displaySummary.tag.toLowerCase()}`);

  function formatCompact(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
    return String(n);
  }

  function handleShufflePeople() {
    shuffleSeed = nextShuffleSeed(shuffleSeed);
  }

  function handleOpenMedia(items: MediaModalItem[], index: number) {
    if (items.length === 0) return;
    mediaModal = { items, index };
  }

  function handleCloseMedia() {
    mediaModal = null;
  }

  function handleMediaIndexChange(index: number) {
    if (mediaModal) mediaModal = { ...mediaModal, index };
  }

  function handleOpenZap(target: ZapModalTarget) {
    zapTarget = target;
  }

  function handleCloseZap() {
    zapTarget = null;
  }

  function handleZapPaid(amountSats: number, paidTarget: ZapModalTarget) {
    if (paidTarget.targetEvent?.id) {
      const noteId = paidTarget.targetEvent.id.toLowerCase();
      lastPaidZap = {
        noteId,
        amountSats,
        seq: (lastPaidZap?.seq ?? 0) + 1,
      };
    }
  }

  $effect(() => {
    onScrollEl?.(localScrollEl);
    return () => {
      onScrollEl?.(null);
    };
  });

  $effect(() => {
    void tag;
    linkCopied = false;
    shuffleSeed = 0;
    mediaModal = null;
    zapTarget = null;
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
            <span>Finding people ({displaySummary.totalAuthors})…</span>
          {:else}
            <span>{formatCompact(displaySummary.totalAuthors)} people in graph</span>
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

  <div
    bind:this={localScrollEl}
    data-testid="topic-scroll-body"
    class="flex-1 min-h-0 overflow-y-auto overscroll-contain [overflow-anchor:auto] px-3.5 py-2.5 space-y-3"
  >
    {#if displaySummary.topClusters.length > 0}
      <div class="flex flex-wrap gap-1.5">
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

    {#if topicPeople.length > 0}
      <HorizontalAvatarStrip
        testId="topic-people-strip"
        totalCount={topicPeople.length}
        resetKey={topicPeopleResetKey}
        ready={topicPeople.length > 0}
        {active}
        pageSize={24}
        avatarSize={34}
        showNames={true}
        stripClassName="flex items-start gap-2 overflow-x-auto overscroll-x-contain no-scrollbar py-1 px-0.5 min-h-[60px]"
        getCachedFirstPage={() => paginateRelationItems(topicPeople, 0, 24, shuffleSeed)}
        fetchPage={(offset, limit) =>
          Promise.resolve(paginateRelationItems(topicPeople, offset, limit, shuffleSeed))}
      >
        {#snippet headerLeft()}
          <div class="flex items-baseline gap-1.5 shrink-0">
            <span class="text-[11px] font-medium text-slate-400">People</span>
            <span class="text-[11px] text-slate-500 tabular-nums">
              {formatCompact(topicPeople.length)}
            </span>
          </div>
        {/snippet}
        {#snippet headerRight()}
          {#if topicPeople.length > 1}
            <button
              type="button"
              data-testid="topic-shuffle-btn"
              onclick={handleShufflePeople}
              title="Shuffle people"
              class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-800/65 hover:bg-slate-700/80 border border-slate-600/50 text-[10.5px] font-medium text-slate-200 hover:text-white transition-colors cursor-pointer"
            >
              <svg
                viewBox="0 0 24 24"
                fill="currentColor"
                class="w-3 h-3 opacity-85 shrink-0"
                aria-hidden="true"
              >
                <path
                  d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"
                />
              </svg>
              <span>Shuffle</span>
            </button>
          {/if}
        {/snippet}
      </HorizontalAvatarStrip>
    {:else if !displaySummary.loading}
      <div class="py-1 text-xs text-slate-400">
        No visible graph people matched #{displaySummary.tag} yet.
      </div>
    {/if}

    <UserPostsFeed
      mode="topic"
      topicTag={displaySummary.tag}
      feedKey={topicFeedKey}
      authorHints={displaySummary.authorHints}
      {active}
      viewerPubKey={signedInPubKey ?? currentUser}
      {signedInPubKey}
      {canWrite}
      {viewerFollowedSet}
      {viewerMutedSet}
      {onToggleFollow}
      {onToggleMute}
      {onLikePost}
      {onRepostPost}
      {onReplyPost}
      onOpenMedia={handleOpenMedia}
      onOpenZap={handleOpenZap}
      {onOpenThread}
      {lastPaidZap}
      {onRequireSignIn}
    />
  </div>

  <MediaModal
    open={mediaModal !== null}
    items={mediaModal?.items ?? []}
    index={mediaModal?.index ?? 0}
    onClose={handleCloseMedia}
    onIndexChange={handleMediaIndexChange}
    {onOpenThread}
  />

  <ZapModal
    open={zapTarget !== null}
    target={zapTarget}
    onClose={handleCloseZap}
    onPaid={handleZapPaid}
  />
</div>
