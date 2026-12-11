<script lang="ts" module>
  import type { ClusterTopicLabel } from "../utils/clusterTopicLabeler";

  export interface ClusterUserPreview {
    pubKey: string;
    name: string;
    nip05: string;
    picture?: string;
    distance: number;
  }

  export interface ClusterCardSummary {
    id: number;
    title: string;
    size: number;
    colorCss: string;
    topic?: ClusterTopicLabel;
    users: ClusterUserPreview[];
  }

  export interface ProfileClusterBadge {
    id: number;
    label: string;
    colorCss: string;
  }
</script>

<script lang="ts">
  import Avatar from "../ui/Avatar.svelte";
  import CardHeader from "../ui/CardHeader.svelte";
  import UserName from "../ui/UserName.svelte";
  import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
  import { openTopicView } from "../utils/topicFocus";
  import { graphClient } from "../worker/graphClient";

  interface Props {
    clusterId: number;
    summary: ClusterCardSummary | null;
    active?: boolean;
    onScrollEl?: (el: HTMLDivElement | null) => void;
    onBack?: () => void;
    onClose?: () => void;
    onSelectUser: (pubKey: string) => void;
  }

  let {
    clusterId,
    summary = null,
    active = true,
    onScrollEl = undefined,
    onBack = undefined,
    onClose = undefined,
    onSelectUser,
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
        }
  );

  function formatCompact(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
    return String(n);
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
          <div class="text-[11px] text-slate-400 leading-tight tabular-nums">
            {formatCompact(displaySummary.size)} users
          </div>
        {/if}
      </div>
    {/snippet}
  </CardHeader>

  <div
    bind:this={localScrollEl}
    data-testid="cluster-scroll-body"
    class="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3.5 py-2.5 space-y-3"
  >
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
          Topics · click to sparkle across graph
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
              <span>{term.label.startsWith("#") ? term.label : `#${term.label}`}</span>
            </button>
          {/each}
        </div>
      </div>
    {/if}

    {#if displaySummary.users.length > 0}
      <div>
        <div class="text-[11px] font-medium text-slate-400 mb-1.5">Core people</div>
        <div class="flex flex-col gap-0.5">
          {#each displaySummary.users as u (u.pubKey)}
            <button
              type="button"
              onmouseenter={() => {
                setHoveredGraphUser(u.pubKey);
                graphClient.prefetchProfileCard(u.pubKey);
              }}
              onmouseleave={() => clearHoveredGraphUser(u.pubKey)}
              onclick={() => {
                clearHoveredGraphUser(u.pubKey);
                onSelectUser(u.pubKey);
              }}
              class="flex items-center gap-2.5 px-2 py-1.5 rounded-xl hover:bg-white/10 transition-colors text-left cursor-pointer"
            >
              <Avatar
                width={28}
                showBadge={false}
                pubKey={u.pubKey}
                name={u.name}
                nip05={u.nip05}
                picture={u.picture}
              />
              <UserName
                pubKey={u.pubKey}
                name={u.name}
                nip05={u.nip05}
                className="text-xs font-medium text-slate-100 truncate"
              />
            </button>
          {/each}
        </div>
      </div>
    {:else if displaySummary.size === 0}
      <div class="py-5 text-center text-xs text-slate-400">
        Loading community details…
      </div>
    {/if}
  </div>
</div>
