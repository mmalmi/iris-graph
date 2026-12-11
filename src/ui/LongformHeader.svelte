<script lang="ts">
  import { getLongformMetadata } from "../utils/noteParser";

  interface Props {
    event: { kind?: number; tags?: readonly string[][] };
    compact?: boolean;
    showSummary?: boolean;
  }

  let { event, compact = false, showSummary = true }: Props = $props();

  const metadata = $derived(getLongformMetadata(event));
</script>

{#if metadata}
  <div
    data-testid="longform-header"
    class={`flex min-w-0 flex-col ${compact ? "gap-0.5 mb-1" : "gap-1 mb-1.5"}`}
  >
    <div
      class={`${
        compact ? "text-xs leading-4 font-semibold" : "text-sm leading-5 font-semibold"
      } text-slate-50 break-words [overflow-wrap:anywhere]`}
    >
      {metadata.title}
    </div>
    {#if metadata.summary && !compact && showSummary}
      <div class="text-[11.5px] leading-[17px] text-slate-300/80 line-clamp-3 break-words [overflow-wrap:anywhere]">
        {metadata.summary}
      </div>
    {/if}
  </div>
{/if}
