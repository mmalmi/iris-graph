<script lang="ts" module>
  import type { ClusterTopicLabel } from "../utils/clusterTopicLabeler";
  import type { PostAuthorMeta } from "../utils/noteEngagementCache";
  import type { RelationsPage } from "../worker/protocol";

  export interface ClusterUserPreview {
    pubKey: string;
    name: string;
    nip05: string;
    picture?: string;
    distance: number;
  }

  export interface ClusterConnectionPreview {
    otherId: number;
    title: string;
    colorCss: string;
    pairs: number;
    mutual: number;
  }

  export interface ClusterCardSummary {
    parentLabel?: string;
    id: number;
    title: string;
    size: number;
    colorCss: string;
    topic?: ClusterTopicLabel;
    users: ClusterUserPreview[];
    connections?: ClusterConnectionPreview[];
    peopleRevision?: string;
    getPeoplePage?: (offset: number, limit: number, shuffleSeed?: number) => RelationsPage;
    feedAuthors?: string[];
    authorHints?: ReadonlyMap<string, PostAuthorMeta>;
  }

  export interface ProfileClusterBadge {
    id: number;
    label: string;
    colorCss: string;
  }
</script>

<script lang="ts">
  import type { NostrEvent } from "nostr-pubsub";
  import CardHeader from "../ui/CardHeader.svelte";
  import HorizontalAvatarStrip from "../ui/HorizontalAvatarStrip.svelte";
  import MediaModal from "../ui/MediaModal.svelte";
  import UserPostsFeed from "../ui/UserPostsFeed.svelte";
  import ZapModal, { type ZapModalTarget } from "../ui/ZapModal.svelte";
  import type { MediaModalItem } from "../utils/mediaModal";
  import { nextShuffleSeed, paginateRelationItems } from "../utils/seededShuffle";
  import { openTopicView } from "../utils/topicFocus";
  import type { RelationUserItem } from "../worker/protocol";

  interface Props {
    clusterId: number;
    summary: ClusterCardSummary | null;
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
    onSelectBridge?: (clusterA: number, clusterB: number) => void;
    onSelectUser: (pubKey: string) => void;
  }

  let {
    clusterId,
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
    onSelectBridge = undefined,
    onSelectUser: _onSelectUser,
  }: Props = $props();

  let localScrollEl = $state<HTMLDivElement | null>(null);
  let shuffleSeed = $state(0);
  let mediaModal = $state<{ items: MediaModalItem[]; index: number } | null>(null);
  let zapTarget = $state<ZapModalTarget | null>(null);
  let lastPaidZap = $state<{ noteId: string; amountSats: number; seq: number } | null>(null);

  const displaySummary = $derived<ClusterCardSummary>(
    summary && summary.id === clusterId
      ? summary
      : {
          id: clusterId,
          title: `Cluster ${clusterId + 1}`,
          size: 0,
          colorCss: "#a78bfa",
          users: [],
          feedAuthors: [],
        }
  );

  const feedAuthors = $derived.by(() => {
    if (displaySummary.feedAuthors && displaySummary.feedAuthors.length > 0) {
      return displaySummary.feedAuthors;
    }
    return displaySummary.users.map((u) => u.pubKey);
  });

  const clusterFeedKey = $derived(
    feedAuthors.length > 0
      ? `cluster:${clusterId}:${feedAuthors.length}:${feedAuthors[0]}:${feedAuthors[feedAuthors.length - 1]}`
      : `cluster:${clusterId}:empty`
  );

  const feedScopeLabel = $derived(
    feedAuthors.length > 0 && displaySummary.size > feedAuthors.length
      ? `top ${feedAuthors.length} in feed`
      : null
  );

  function formatCompact(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
    return String(n);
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

  const fallbackPeople = $derived<RelationUserItem[]>(
    displaySummary.users.map((u) => ({
      pubKey: u.pubKey,
      name: u.name,
      nip05: u.nip05 || undefined,
      picture: u.picture,
      distance: u.distance,
      followedByFriendsCount: 0,
      followerCount: 0,
    }))
  );

  const peopleCount = $derived(
    displaySummary.getPeoplePage
      ? Math.max(displaySummary.size, fallbackPeople.length)
      : fallbackPeople.length
  );

  const peopleResetKey = $derived(
    `cluster:${clusterId}:${peopleCount > 0 ? 1 : 0}:${shuffleSeed}`
  );

  function getPeoplePageSync(offset: number, limit: number): RelationsPage {
    if (displaySummary.getPeoplePage) {
      return displaySummary.getPeoplePage(offset, limit, shuffleSeed);
    }
    return paginateRelationItems(fallbackPeople, offset, limit, shuffleSeed);
  }

  function handleShufflePeople() {
    shuffleSeed = nextShuffleSeed(shuffleSeed);
  }

  $effect(() => {
    void clusterId;
    shuffleSeed = 0;
    mediaModal = null;
    zapTarget = null;
  });

  $effect(() => {
    onScrollEl?.(localScrollEl);
    return () => {
      onScrollEl?.(null);
    };
  });

  $effect(() => {
    if (!active || typeof document === "undefined") return;
    document.title = `${displaySummary.title} — Nostr Social Graph`;
  });
</script>

<div data-testid="cluster-topic-card" class="flex-1 min-h-0 flex flex-col">
  <CardHeader
    testId="cluster-sticky-header"
    {onBack}
    {onClose}
    closeLabel="Close cluster card"
    onScrollTop={() => localScrollEl?.scrollTo({ top: 0, behavior: "smooth" })}
  >
    {#snippet title()}
      <span
        class="w-2.5 h-2.5 rounded-full shrink-0"
        style:background-color={displaySummary.colorCss}
      ></span>
      <div class="min-w-0">
        <div class="text-sm font-semibold text-white leading-tight truncate">
          {displaySummary.title}
        </div>
        {#if displaySummary.size > 0}
          <div class="text-[11px] text-slate-400 leading-tight tabular-nums truncate">
            {feedScopeLabel
              ? `${formatCompact(displaySummary.size)} users · ${feedScopeLabel}`
              : `${formatCompact(displaySummary.size)} users`}
          </div>
        {/if}
      </div>
    {/snippet}
  </CardHeader>

  <div
    bind:this={localScrollEl}
    data-testid="cluster-scroll-body"
    class="flex-1 min-h-0 overflow-y-auto overscroll-contain [overflow-anchor:auto] px-3.5 py-2.5 space-y-3"
  >
    {#if displaySummary.parentLabel}
      <div class="truncate text-xs text-slate-300">Subgroup of {displaySummary.parentLabel}</div>
    {/if}
    {#if displaySummary.topic?.languageBreakdown?.length}
      <div class="flex flex-wrap gap-1.5">
        {#each displaySummary.topic.languageBreakdown.slice(0, 4) as lang}
          <span class="px-2 py-0.5 rounded-md bg-white/5 border border-white/10 text-[11px] text-slate-200">
            {lang.name} {Math.round(lang.share * 100)}%
          </span>
        {/each}
      </div>
    {/if}

    {#if displaySummary.topic?.topTerms?.length}
      <div>
        <div class="text-[11px] font-medium text-slate-400 mb-1.5">
          Topics · click to highlight
        </div>
        <div class="flex flex-wrap gap-1.5">
          {#each displaySummary.topic.topTerms as term (term.term)}
            <button
              type="button"
              data-testid="cluster-card-topic-btn"
              onclick={() => openTopicView(term.searchTag)}
              class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-violet-500/15 hover:bg-amber-400/20 border border-violet-300/30 hover:border-amber-300/60 text-xs text-violet-100 hover:text-amber-100 transition-colors cursor-pointer"
              title={`Highlight #${term.searchTag} authors across the graph`}
            >
              <span>#{term.searchTag.toLowerCase()}</span>
            </button>
          {/each}
        </div>
      </div>
    {/if}

    {#if displaySummary.connections?.length && onSelectBridge}
      <div>
        <div class="text-[11px] font-medium text-slate-400 mb-1.5">
          Connected clusters
        </div>
        <div class="flex flex-wrap gap-1.5">
          {#each displaySummary.connections as conn (conn.otherId)}
            <button
              type="button"
              data-testid="cluster-connection-chip"
              onclick={() => onSelectBridge(displaySummary.id, conn.otherId)}
              class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/[0.04] hover:bg-white/[0.09] border border-white/10 hover:border-white/25 text-xs text-slate-100 transition-colors cursor-pointer max-w-full"
              title={`Inspect ${conn.pairs.toLocaleString()} follow links with ${conn.title}`}
            >
              <span
                class="w-2 h-2 rounded-full shrink-0"
                style:background-color={conn.colorCss}
              ></span>
              <span class="truncate max-w-[140px]">{conn.title}</span>
              <span class="text-[10.5px] text-slate-400 tabular-nums shrink-0">
                {formatCompact(conn.pairs)}
              </span>
            </button>
          {/each}
        </div>
      </div>
    {/if}

    {#if peopleCount > 0}
      <HorizontalAvatarStrip
        testId="cluster-people-strip"
        totalCount={peopleCount}
        resetKey={peopleResetKey}
        ready={peopleCount > 0}
        {active}
        pageSize={24}
        avatarSize={34}
        showNames={true}
        stripClassName="flex items-start gap-2 overflow-x-auto overscroll-x-contain no-scrollbar py-1 px-0.5 min-h-[60px]"
        getCachedFirstPage={() => getPeoplePageSync(0, 24)}
        fetchPage={(offset, limit) => Promise.resolve(getPeoplePageSync(offset, limit))}
      >
        {#snippet headerLeft()}
          <div class="flex items-baseline gap-1.5 shrink-0">
            <span class="text-[11px] font-medium text-slate-400">People</span>
            <span class="text-[11px] text-slate-500 tabular-nums">{formatCompact(peopleCount)}</span>
          </div>
        {/snippet}
        {#snippet headerRight()}
          {#if peopleCount > 1}
            <button
              type="button"
              data-testid="cluster-shuffle-btn"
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
    {:else if displaySummary.size === 0}
      <div class="py-5 text-center text-xs text-slate-400">
        Loading community details…
      </div>
    {/if}

    {#if feedAuthors.length > 0}
      <UserPostsFeed
        mode="cluster"
        authors={feedAuthors}
        feedKey={clusterFeedKey}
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
    {/if}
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
