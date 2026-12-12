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
  import CardPostsFeed from "../ui/CardPostsFeed.svelte";
  import PeopleShuffleStrip from "../ui/PeopleShuffleStrip.svelte";
  import { paginateRelationItems } from "../utils/seededShuffle";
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

  const clusterResetKey = $derived(`cluster:${clusterId}`);

  function getPeoplePageSync(offset: number, limit: number, seed: number): RelationsPage {
    if (displaySummary.getPeoplePage) {
      return displaySummary.getPeoplePage(offset, limit, seed);
    }
    return paginateRelationItems(fallbackPeople, offset, limit, seed);
  }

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
              title={conn.mutual > 0
                ? `${conn.mutual.toLocaleString()} mutual follows (${conn.pairs.toLocaleString()} total links) with ${conn.title}`
                : `${conn.pairs.toLocaleString()} follow links with ${conn.title}`}
            >
              <span
                class="w-2 h-2 rounded-full shrink-0"
                style:background-color={conn.colorCss}
              ></span>
              <span class="truncate max-w-[140px]">{conn.title}</span>
              <span class="text-[10.5px] text-slate-400 tabular-nums shrink-0">
                {conn.mutual > 0 ? `↔ ${formatCompact(conn.mutual)}` : formatCompact(conn.pairs)}
              </span>
            </button>
          {/each}
        </div>
      </div>
    {/if}

    {#if peopleCount > 0}
      <PeopleShuffleStrip
        testId="cluster-people-strip"
        shuffleTestId="cluster-shuffle-btn"
        totalCount={peopleCount}
        resetKey={clusterResetKey}
        ready={peopleCount > 0}
        {active}
        getPage={getPeoplePageSync}
      />
    {:else if displaySummary.size === 0}
      <div class="py-5 text-center text-xs text-slate-400">
        Loading community details…
      </div>
    {/if}

    {#if feedAuthors.length > 0}
      <CardPostsFeed
        mode="cluster"
        authors={feedAuthors}
        feedKey={clusterFeedKey}
        resetKey={clusterResetKey}
        authorHints={displaySummary.authorHints}
        {active}
        {currentUser}
        {signedInPubKey}
        {canWrite}
        {viewerFollowedSet}
        {viewerMutedSet}
        {onToggleFollow}
        {onToggleMute}
        {onLikePost}
        {onRepostPost}
        {onReplyPost}
        {onOpenThread}
        {onRequireSignIn}
      />
    {/if}
  </div>
</div>
