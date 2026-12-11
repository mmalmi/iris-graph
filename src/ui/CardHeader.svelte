<script lang="ts">
  import type { Snippet } from "svelte";

  interface Props {
    testId?: string;
    onBack?: () => void;
    onClose?: () => void;
    closeLabel?: string;
    closeTestId?: string;
    onScrollTop?: () => void;
    title: Snippet;
    actions?: Snippet;
  }

  let {
    testId = undefined,
    onBack = undefined,
    onClose = undefined,
    closeLabel = "Close",
    closeTestId = undefined,
    onScrollTop = undefined,
    title,
    actions = undefined,
  }: Props = $props();
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
  data-testid={testId}
  data-sheet-handle="true"
  onclick={(e) => {
    if ((e.target as HTMLElement | null)?.closest("button, a")) return;
    onScrollTop?.();
  }}
  title={onScrollTop ? "Scroll to top" : undefined}
  class="shrink-0 h-[50px] flex items-center justify-between gap-2 px-3 border-b border-slate-700/55 cursor-pointer select-none"
>
  <div class="flex items-center gap-2 min-w-0">
    {#if onBack}
      <button
        type="button"
        data-testid="card-back-btn"
        onclick={onBack}
        aria-label="Go back"
        title="Back"
        class="inline-flex items-center justify-center w-8 h-8 -ml-1 rounded-full text-slate-300 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer shrink-0"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
          <path
            fill-rule="evenodd"
            d="M17 10a.75.75 0 0 1-.75.75H5.612l4.158 3.96a.75.75 0 1 1-1.04 1.08l-5.5-5.25a.75.75 0 0 1 0-1.08l5.5-5.25a.75.75 0 1 1 1.04 1.08L5.612 9.25H16.25A.75.75 0 0 1 17 10Z"
            clip-rule="evenodd"
          />
        </svg>
      </button>
    {/if}
    {@render title()}
  </div>

  <div class="flex items-center gap-1 shrink-0">
    {#if actions}
      {@render actions()}
    {/if}
    {#if onClose}
      <button
        type="button"
        data-testid={closeTestId}
        onclick={onClose}
        class="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer shrink-0"
        aria-label={closeLabel}
        title="Close (Esc)"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
          <path
            d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z"
          />
        </svg>
      </button>
    {/if}
  </div>
</div>
