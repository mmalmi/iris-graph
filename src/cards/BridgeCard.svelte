<script lang="ts" module>
  import type { PostAuthorMeta } from "../utils/noteEngagementCache";
  import type { RelationUserItem } from "../worker/protocol";

  export interface BridgeClusterRef {
    id: number;
    title: string;
    size: number;
    colorCss: string;
  }

  export interface BridgeMemberItem extends RelationUserItem {
    /** Bitmask of bridge directions this person participates in: 1 = mutual, 2 = a -> b, 4 = b -> a. */
    mask: number;
  }

  export interface BridgeCardSummary {
    clusterA: BridgeClusterRef;
    clusterB: BridgeClusterRef;
    pairs: number;
    mutual: number;
    aToB: number;
    bToA: number;
    members: BridgeMemberItem[];
    memberCounts: {
      all: number;
      mutual: number;
      aToB: number;
      bToA: number;
    };
    authorHints?: ReadonlyMap<string, PostAuthorMeta>;
    loading?: boolean;
  }
</script>

<script lang="ts">
  import type { NostrEvent } from "nostr-pubsub";
  import { EDGE_INCOMING_CSS, EDGE_MUTUAL_CSS, EDGE_OUTGOING_CSS } from "../graph/webglRenderer";
  import CardHeader from "../ui/CardHeader.svelte";
  import CardPostsFeed from "../ui/CardPostsFeed.svelte";
  import PeopleShuffleStrip from "../ui/PeopleShuffleStrip.svelte";
  import { MAX_FEED_AUTHORS_PER_REQ } from "../utils/liveNostr";
  import { paginateRelationItems } from "../utils/seededShuffle";

  type DirectionFilter = "mutual" | "aToB" | "bToA" | "all";

  interface Props {
    clusterA: number;
    clusterB: number;
    summary?: BridgeCardSummary | null;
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
    onScrollEl?: (node: HTMLDivElement | null) => void;
    onBack?: () => void;
    onClose: () => void;
    onSelectCluster?: (clusterId: number) => void;
    onSelectUser?: (pubKey: string) => void;
  }

  let {
    clusterA,
    clusterB,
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
    onClose,
    onSelectCluster = undefined,
    onSelectUser: _onSelectUser = undefined,
  }: Props = $props();

  let localScrollEl = $state<HTMLDivElement | null>(null);
  let lastKnownSummary = $state<BridgeCardSummary | null>(null);
  let userPickedDir = $state<DirectionFilter | null>(null);

  $effect(() => {
    void clusterA;
    void clusterB;
    userPickedDir = null;
  });

  $effect(() => {
    if (
      summary &&
      summary.clusterA.id === clusterA &&
      summary.clusterB.id === clusterB
    ) {
      lastKnownSummary = summary;
    }
  });

  const displaySummary = $derived<BridgeCardSummary>(
    summary && summary.clusterA.id === clusterA && summary.clusterB.id === clusterB
      ? summary
      : lastKnownSummary &&
          lastKnownSummary.clusterA.id === clusterA &&
          lastKnownSummary.clusterB.id === clusterB
        ? lastKnownSummary
        : {
            clusterA: { id: clusterA, title: `Cluster ${clusterA + 1}`, size: 0, colorCss: "#a78bfa" },
            clusterB: { id: clusterB, title: `Cluster ${clusterB + 1}`, size: 0, colorCss: "#38bdf8" },
            pairs: 0,
            mutual: 0,
            aToB: 0,
            bToA: 0,
            members: [],
            memberCounts: { all: 0, mutual: 0, aToB: 0, bToA: 0 },
            loading: true,
          }
  );

  // Default to mutual bridge members whenever mutual connections exist; fall back to all for one-way-only bridges.
  const dirFilter = $derived<DirectionFilter>(
    userPickedDir ?? (displaySummary.mutual > 0 || displaySummary.loading ? "mutual" : "all")
  );

  const filteredPeople = $derived.by<BridgeMemberItem[]>(() => {
    const members = displaySummary.members;
    if (dirFilter === "all") return members;
    const bit = dirFilter === "mutual" ? 1 : dirFilter === "aToB" ? 2 : 4;
    return members.filter((m) => (m.mask & bit) !== 0);
  });

  const filteredTotalCount = $derived.by(() => {
    const c = displaySummary.memberCounts;
    const exact =
      dirFilter === "mutual"
        ? c.mutual
        : dirFilter === "aToB"
          ? c.aToB
          : dirFilter === "bToA"
            ? c.bToA
            : c.all;
    return Math.max(exact, filteredPeople.length);
  });

  const peopleStripResetKey = $derived(`bridge:${clusterA}:${clusterB}:${dirFilter}`);

  const feedAuthors = $derived(
    filteredPeople.slice(0, MAX_FEED_AUTHORS_PER_REQ).map((m) => m.pubKey)
  );

  const bridgeFeedKey = $derived(
    feedAuthors.length > 0
      ? `bridge:${clusterA}:${clusterB}:${dirFilter}:${feedAuthors.length}:${feedAuthors[0]}:${feedAuthors[feedAuthors.length - 1]}`
      : `bridge:${clusterA}:${clusterB}:${dirFilter}:empty`
  );

  $effect(() => {
    onScrollEl?.(localScrollEl);
    return () => {
      onScrollEl?.(null);
    };
  });

  $effect(() => {
    if (!active || typeof document === "undefined") return;
    document.title = `${displaySummary.clusterA.title} ↔ ${displaySummary.clusterB.title} — Nostr Social Graph`;
  });

  function formatCompact(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
    return n.toLocaleString();
  }
</script>

<div data-testid="bridge-card" class="flex-1 min-h-0 flex flex-col">
  <CardHeader
    testId="bridge-sticky-header"
    {onBack}
    {onClose}
    closeLabel="Close bridge card"
    onScrollTop={() => localScrollEl?.scrollTo({ top: 0, behavior: "smooth" })}
  >
    {#snippet title()}
      <span class="flex items-center -space-x-1 shrink-0" aria-hidden="true">
        <span
          class="w-2.5 h-2.5 rounded-full ring-1 ring-[#0b0f1c]"
          style:background-color={displaySummary.clusterA.colorCss}
        ></span>
        <span
          class="w-2.5 h-2.5 rounded-full ring-1 ring-[#0b0f1c]"
          style:background-color={displaySummary.clusterB.colorCss}
        ></span>
      </span>
      <div class="min-w-0">
        <div class="text-sm font-semibold text-white leading-tight truncate">
          {displaySummary.clusterA.title} ↔ {displaySummary.clusterB.title}
        </div>
        {#if displaySummary.pairs > 0}
          <div class="text-[11px] text-slate-400 leading-tight tabular-nums truncate">
            {displaySummary.pairs.toLocaleString()} {displaySummary.pairs === 1 ? "link" : "links"}{#if displaySummary.mutual > 0}{" · "}{displaySummary.mutual.toLocaleString()} mutual{/if}
          </div>
        {/if}
      </div>
    {/snippet}
  </CardHeader>

  <div
    bind:this={localScrollEl}
    data-testid="bridge-scroll-body"
    class="flex-1 min-h-0 overflow-y-auto overscroll-contain [overflow-anchor:auto] px-3.5 py-2.5 space-y-3"
  >
    <!-- Connected clusters quick navigation -->
    <div class="grid grid-cols-2 gap-2">
      {#each [displaySummary.clusterA, displaySummary.clusterB] as cluster (cluster.id)}
        <button
          type="button"
          onclick={() => onSelectCluster?.(cluster.id)}
          class="flex items-center gap-2 min-w-0 px-2.5 py-2 rounded-xl border border-slate-700/60 bg-slate-900/55 hover:bg-slate-800/75 hover:border-slate-500/70 transition-colors cursor-pointer text-left"
        >
          <span
            class="w-2.5 h-2.5 rounded-full shrink-0"
            style:background-color={cluster.colorCss}
          ></span>
          <div class="min-w-0">
            <div class="text-xs font-medium text-slate-100 truncate">{cluster.title}</div>
            {#if cluster.size > 0}
              <div class="text-[10px] text-slate-400 tabular-nums">{formatCompact(cluster.size)} users</div>
            {/if}
          </div>
        </button>
      {/each}
    </div>

    <!-- Direction filter chips (default: mutuals when present) -->
    {#if displaySummary.pairs > 0}
      <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter link direction">
        {#if displaySummary.mutual > 0}
          <button
            type="button"
            onclick={() => (userPickedDir = "mutual")}
            class={`px-2 py-1 rounded-full text-[11px] font-medium border transition-colors cursor-pointer tabular-nums ${
              dirFilter === "mutual"
                ? "bg-emerald-500/20 border-emerald-400/55 text-emerald-100"
                : "bg-slate-900/50 border-slate-700/55 text-slate-300 hover:border-emerald-400/40"
            }`}
          >
            <span style:color={EDGE_MUTUAL_CSS}>↔</span> {formatCompact(displaySummary.mutual)}
          </button>
        {/if}
        {#if displaySummary.aToB > 0}
          <button
            type="button"
            onclick={() => (userPickedDir = "aToB")}
            class={`px-2 py-1 rounded-full text-[11px] font-medium border transition-colors cursor-pointer tabular-nums ${
              dirFilter === "aToB"
                ? "bg-sky-500/20 border-sky-400/55 text-sky-100"
                : "bg-slate-900/50 border-slate-700/55 text-slate-300 hover:border-sky-400/40"
            }`}
          >
            <span style:color={EDGE_OUTGOING_CSS}>→</span> {formatCompact(displaySummary.aToB)}
          </button>
        {/if}
        {#if displaySummary.bToA > 0}
          <button
            type="button"
            onclick={() => (userPickedDir = "bToA")}
            class={`px-2 py-1 rounded-full text-[11px] font-medium border transition-colors cursor-pointer tabular-nums ${
              dirFilter === "bToA"
                ? "bg-amber-500/20 border-amber-400/55 text-amber-100"
                : "bg-slate-900/50 border-slate-700/55 text-slate-300 hover:border-amber-400/40"
            }`}
          >
            <span style:color={EDGE_INCOMING_CSS}>←</span> {formatCompact(displaySummary.bToA)}
          </button>
        {/if}
        <button
          type="button"
          onclick={() => (userPickedDir = "all")}
          class={`px-2 py-1 rounded-full text-[11px] font-medium border transition-colors cursor-pointer tabular-nums ${
            dirFilter === "all"
              ? "bg-slate-200/15 border-slate-300/45 text-white"
              : "bg-slate-900/50 border-slate-700/55 text-slate-300 hover:border-slate-500/65"
          }`}
        >
          All {formatCompact(displaySummary.pairs)}
        </button>
      </div>
    {/if}

    <!-- Horizontal people sidescroller with shuffle (reused across Cluster, Topic, and Bridge cards) -->
    {#if filteredPeople.length > 0}
      <PeopleShuffleStrip
        testId="bridge-people-strip"
        shuffleTestId="bridge-shuffle-btn"
        label={dirFilter === "mutual" ? "Mutuals" : "People"}
        totalCount={filteredTotalCount}
        resetKey={peopleStripResetKey}
        ready={filteredPeople.length > 0}
        {active}
        getPage={(offset, limit, seed) => paginateRelationItems(filteredPeople, offset, limit, seed)}
      />
    {:else if displaySummary.loading}
      <div class="py-4 text-center text-xs text-slate-400">Loading people…</div>
    {:else}
      <div class="py-4 text-center text-xs text-slate-400">No people in this filter.</div>
    {/if}

    <!-- Posts feed from the bridging people -->
    {#if feedAuthors.length > 0}
      <CardPostsFeed
        mode="cluster"
        authors={feedAuthors}
        feedKey={bridgeFeedKey}
        resetKey={peopleStripResetKey}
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
