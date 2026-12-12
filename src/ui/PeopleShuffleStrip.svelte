<script lang="ts">
  import HorizontalAvatarStrip from "./HorizontalAvatarStrip.svelte";
  import { nextShuffleSeed } from "../utils/seededShuffle";
  import type { RelationsPage } from "../worker/protocol";

  interface Props {
    testId: string;
    shuffleTestId: string;
    label?: string;
    totalCount: number;
    resetKey: string;
    ready?: boolean;
    active?: boolean;
    pageSize?: number;
    avatarSize?: number;
    getPage: (offset: number, limit: number, shuffleSeed: number) => RelationsPage;
  }

  let {
    testId,
    shuffleTestId,
    label = "People",
    totalCount,
    resetKey,
    ready = true,
    active = true,
    pageSize = 24,
    avatarSize = 34,
    getPage,
  }: Props = $props();

  let shuffleSeed = $state(0);

  $effect(() => {
    void resetKey;
    shuffleSeed = 0;
  });

  const stripResetKey = $derived(`${resetKey}:${totalCount > 0 ? 1 : 0}:${shuffleSeed}`);

  function formatCompact(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
    return String(n);
  }

  function handleShuffle() {
    shuffleSeed = nextShuffleSeed(shuffleSeed);
  }
</script>

<HorizontalAvatarStrip
  {testId}
  {totalCount}
  resetKey={stripResetKey}
  ready={ready && totalCount > 0}
  {active}
  {pageSize}
  {avatarSize}
  showNames={true}
  stripClassName="flex items-start gap-2 overflow-x-auto overscroll-x-contain no-scrollbar py-1 px-0.5 min-h-[60px]"
  getCachedFirstPage={() => getPage(0, pageSize, shuffleSeed)}
  fetchPage={(offset, limit) => Promise.resolve(getPage(offset, limit, shuffleSeed))}
>
  {#snippet headerLeft()}
    <div class="flex items-baseline gap-1.5 shrink-0">
      <span class="text-[11px] font-medium text-slate-400">{label}</span>
      <span class="text-[11px] text-slate-500 tabular-nums">{formatCompact(totalCount)}</span>
    </div>
  {/snippet}
  {#snippet headerRight()}
    {#if totalCount > 1}
      <button
        type="button"
        data-testid={shuffleTestId}
        onclick={handleShuffle}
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
