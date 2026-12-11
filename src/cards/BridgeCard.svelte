<script lang="ts" module>
  export interface BridgeClusterRef {
    id: number;
    title: string;
    size: number;
    colorCss: string;
  }

  export interface BridgeAccountRef {
    pubKey: string;
    name: string;
    nip05?: string;
    picture?: string | null;
    distance: number;
  }

  export interface BridgePairRow {
    left: BridgeAccountRef;
    right: BridgeAccountRef;
    /** 1 = mutual (↔), 2 = left -> right (→), 3 = right -> left (←) */
    dir: 1 | 2 | 3;
  }

  export interface BridgeCardSummary {
    clusterA: BridgeClusterRef;
    clusterB: BridgeClusterRef;
    pairs: number;
    mutual: number;
    aToB: number;
    bToA: number;
    rows: BridgePairRow[];
    loading?: boolean;
  }
</script>

<script lang="ts">
  import { EDGE_INCOMING_CSS, EDGE_MUTUAL_CSS, EDGE_OUTGOING_CSS } from "../graph/webglRenderer";
  import Avatar from "../ui/Avatar.svelte";
  import CardHeader from "../ui/CardHeader.svelte";
  import UserName from "../ui/UserName.svelte";
  import { setHoveredGraphUser } from "../utils/hoverHighlight";
  import { graphClient } from "../worker/graphClient";

  type DirectionFilter = "all" | "mutual" | "aToB" | "bToA";

  let {
    clusterA,
    clusterB,
    summary = null,
    active = true,
    onScrollEl,
    onBack,
    onClose,
    onSelectCluster,
    onSelectUser,
  }: {
    clusterA: number;
    clusterB: number;
    summary?: BridgeCardSummary | null;
    active?: boolean;
    onScrollEl?: (node: HTMLDivElement | null) => void;
    onBack?: () => void;
    onClose: () => void;
    onSelectCluster?: (clusterId: number) => void;
    onSelectUser: (pubKey: string) => void;
  } = $props();

  let localScrollEl = $state<HTMLDivElement | null>(null);
  let lastKnownSummary = $state<BridgeCardSummary | null>(null);
  let dirFilter = $state<DirectionFilter>("all");
  let visibleLimit = $state(40);

  $effect(() => {
    void clusterA;
    void clusterB;
    dirFilter = "all";
    visibleLimit = 40;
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
            rows: [],
            loading: true,
          }
  );

  const filteredRows = $derived.by(() => {
    const rows = displaySummary.rows;
    if (dirFilter === "all") return rows;
    const want = dirFilter === "mutual" ? 1 : dirFilter === "aToB" ? 2 : 3;
    return rows.filter((r) => r.dir === want);
  });

  const visibleRows = $derived(filteredRows.slice(0, visibleLimit));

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

    <!-- Direction filter chips -->
    {#if displaySummary.pairs > 0}
      <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter link direction">
        <button
          type="button"
          onclick={() => { dirFilter = "all"; visibleLimit = 40; }}
          class={`px-2 py-1 rounded-full text-[11px] font-medium border transition-colors cursor-pointer tabular-nums ${
            dirFilter === "all"
              ? "bg-slate-200/15 border-slate-300/45 text-white"
              : "bg-slate-900/50 border-slate-700/55 text-slate-300 hover:border-slate-500/65"
          }`}
        >
          All {formatCompact(displaySummary.pairs)}
        </button>
        {#if displaySummary.mutual > 0}
          <button
            type="button"
            onclick={() => { dirFilter = "mutual"; visibleLimit = 40; }}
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
            onclick={() => { dirFilter = "aToB"; visibleLimit = 40; }}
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
            onclick={() => { dirFilter = "bToA"; visibleLimit = 40; }}
            class={`px-2 py-1 rounded-full text-[11px] font-medium border transition-colors cursor-pointer tabular-nums ${
              dirFilter === "bToA"
                ? "bg-amber-500/20 border-amber-400/55 text-amber-100"
                : "bg-slate-900/50 border-slate-700/55 text-slate-300 hover:border-amber-400/40"
            }`}
          >
            <span style:color={EDGE_INCOMING_CSS}>←</span> {formatCompact(displaySummary.bToA)}
          </button>
        {/if}
      </div>
    {/if}

    <!-- Cross-cluster follow pairs -->
    {#if displaySummary.loading && visibleRows.length === 0}
      <div class="py-6 text-center text-xs text-slate-400">Loading connections…</div>
    {:else if visibleRows.length === 0}
      <div class="py-6 text-center text-xs text-slate-400">No direct follows in this filter.</div>
    {:else}
      <div class="space-y-1.5" data-testid="bridge-pairs-list">
        {#each visibleRows as row (`${row.left.pubKey}:${row.right.pubKey}`)}
          <div
            data-testid="bridge-pair-row"
            class="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1.5 rounded-xl border border-slate-800/75 bg-slate-900/40 px-2 py-1.5"
          >
            <button
              type="button"
              onmouseenter={() => {
                setHoveredGraphUser(row.left.pubKey);
                graphClient.prefetchProfileCard(row.left.pubKey);
              }}
              onmouseleave={() => setHoveredGraphUser(null)}
              onclick={() => {
                setHoveredGraphUser(null);
                onSelectUser(row.left.pubKey);
              }}
              class="flex items-center gap-1.5 min-w-0 text-left rounded-lg hover:bg-white/5 px-1 py-0.5 transition-colors cursor-pointer"
            >
              <Avatar
                width={22}
                pubKey={row.left.pubKey}
                name={row.left.name}
                nip05={row.left.nip05}
                picture={row.left.picture ?? undefined}
                distance={row.left.distance}
                showBadge={false}
                showTooltip={false}
              />
              <UserName
                pubKey={row.left.pubKey}
                name={row.left.name}
                nip05={row.left.nip05}
                className="text-xs truncate"
              />
            </button>

            <span
              class="text-xs font-semibold select-none px-0.5"
              style:color={row.dir === 1
                ? EDGE_MUTUAL_CSS
                : row.dir === 2
                  ? EDGE_OUTGOING_CSS
                  : EDGE_INCOMING_CSS}
              title={row.dir === 1 ? "Mutual follow" : row.dir === 2 ? "Follows →" : "Followed by ←"}
            >
              {row.dir === 1 ? "↔" : row.dir === 2 ? "→" : "←"}
            </span>

            <button
              type="button"
              onmouseenter={() => {
                setHoveredGraphUser(row.right.pubKey);
                graphClient.prefetchProfileCard(row.right.pubKey);
              }}
              onmouseleave={() => setHoveredGraphUser(null)}
              onclick={() => {
                setHoveredGraphUser(null);
                onSelectUser(row.right.pubKey);
              }}
              class="flex items-center gap-1.5 min-w-0 text-left rounded-lg hover:bg-white/5 px-1 py-0.5 transition-colors cursor-pointer"
            >
              <Avatar
                width={22}
                pubKey={row.right.pubKey}
                name={row.right.name}
                nip05={row.right.nip05}
                picture={row.right.picture ?? undefined}
                distance={row.right.distance}
                showBadge={false}
                showTooltip={false}
              />
              <UserName
                pubKey={row.right.pubKey}
                name={row.right.name}
                nip05={row.right.nip05}
                className="text-xs truncate"
              />
            </button>
          </div>
        {/each}
      </div>

      {#if visibleLimit < filteredRows.length}
        <button
          type="button"
          onclick={() => (visibleLimit += 40)}
          class="w-full py-1.5 rounded-xl border border-slate-700/60 bg-slate-900/50 hover:bg-slate-800/70 text-xs text-slate-300 transition-colors cursor-pointer"
        >
          Show more ({filteredRows.length - visibleLimit} remaining)
        </button>
      {/if}
    {/if}
  </div>
</div>
