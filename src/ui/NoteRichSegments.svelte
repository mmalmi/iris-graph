<script lang="ts">
  import * as nip19 from "nostr-tools/nip19";
  import type { NostrEvent } from "nostr-pubsub";
  import CustomEmoji from "./CustomEmoji.svelte";
  import InlineNoteQuote from "./InlineNoteQuote.svelte";
  import UserName from "./UserName.svelte";
  import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
  import type { MediaModalItem } from "../utils/mediaModal";
  import type { NoteSegment } from "../utils/noteParser";
  import { encodeTopicRoutePath, routeLink, routerHref } from "../utils/router";
  import { openTopicView } from "../utils/topicFocus";

  const MAX_INLINE_QUOTE_DEPTH = 2;

  interface Props {
    segments: readonly NoteSegment[];
    compact?: boolean;
    active?: boolean;
    showNoteEmbeds?: boolean;
    showMentionHoverCard?: boolean;
    quoteTrail?: readonly string[];
    onOpenMedia?: (items: MediaModalItem[], index: number) => void;
    onOpenThread?: (event: NostrEvent) => void;
  }

  let {
    segments,
    compact = false,
    active = true,
    showNoteEmbeds = undefined,
    showMentionHoverCard = true,
    quoteTrail = [],
    onOpenMedia = undefined,
    onOpenThread = undefined,
  }: Props = $props();

  const embedsEnabled = $derived(showNoteEmbeds ?? !compact);

  function encodeMentionPath(pubkey: string, fallback: string): string {
    try {
      return `/${nip19.npubEncode(pubkey)}`;
    } catch {
      return `/${fallback}`;
    }
  }
</script>

{#each segments as seg}
  {#if seg.type === "text"}
    {seg.text}
  {:else if seg.type === "mention"}
    {@const mentionPath = encodeMentionPath(seg.pubkey, seg.bech32)}
    <a
      href={routerHref(mentionPath)}
      use:routeLink={mentionPath}
      data-testid="note-mention-link"
      data-hover-card-target={showMentionHoverCard ? "" : undefined}
      data-hover-card-pubkey={showMentionHoverCard ? seg.pubkey.toLowerCase() : undefined}
      onmouseenter={() => setHoveredGraphUser(seg.pubkey)}
      onmouseleave={() => clearHoveredGraphUser(seg.pubkey)}
      class="text-violet-300 hover:text-violet-200 hover:underline font-medium"
    >
      @<UserName
        pubKey={seg.pubkey}
        realClassName="text-violet-300 font-medium"
        placeholderClassName="text-violet-300/80 italic"
        highlightInGraph={false}
      />
    </a>
  {:else if seg.type === "event-ref"}
    {@const refBech32 = seg.bech32.toLowerCase()}
    {@const refEventId = seg.eventId?.toLowerCase()}
    {@const canEmbedQuote =
      embedsEnabled &&
      quoteTrail.length < MAX_INLINE_QUOTE_DEPTH &&
      !quoteTrail.includes(refBech32) &&
      (!refEventId || !quoteTrail.includes(refEventId))}
    {#if canEmbedQuote}
      <InlineNoteQuote
        bech32={seg.bech32}
        label={seg.label}
        irisUrl={seg.irisUrl}
        relaysHint={seg.relays}
        {quoteTrail}
        {active}
        {onOpenMedia}
        {onOpenThread}
      />
    {:else}
      {@const isThreadRef = /^(?:note1|nevent1|naddr1)/i.test(seg.bech32)}
      {@const refClass = compact
        ? "text-violet-300 hover:underline"
        : "inline-flex items-center px-1.5 py-0.5 mx-0.5 rounded-md bg-slate-800/75 border border-slate-700/70 text-[11px] text-violet-300 hover:text-violet-200 hover:border-violet-400/50 transition-colors"}
      {#if isThreadRef}
        {@const threadPath = `/${seg.bech32}`}
        <a href={routerHref(threadPath)} use:routeLink={threadPath} class={refClass}>{seg.label}</a>
      {:else}
        <a href={seg.irisUrl} target="_blank" rel="noopener noreferrer" class={refClass}>
          {seg.label}
        </a>
      {/if}
    {/if}
  {:else if seg.type === "hashtag"}
    {@const topicPath = encodeTopicRoutePath(seg.tag)}
    <a
      href={routerHref(topicPath)}
      onclick={(e) => {
        if (
          e.defaultPrevented ||
          e.button !== 0 ||
          e.metaKey ||
          e.ctrlKey ||
          e.shiftKey ||
          e.altKey
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        openTopicView(seg.tag);
      }}
      class="text-violet-300 hover:text-amber-300 hover:underline font-medium cursor-pointer"
      title={`Explore #${seg.tag} on graph`}
    >#{seg.tag}</a>
  {:else if seg.type === "custom-emoji"}
    <CustomEmoji
      shortcode={seg.shortcode}
      url={seg.url}
      size={compact ? 15 : 16}
      className={compact ? "" : "mx-0.5"}
    />
  {:else}
    <a
      href={seg.url}
      target="_blank"
      rel="noopener noreferrer"
      class="text-violet-300 hover:text-violet-200 hover:underline"
    >
      {seg.label}
    </a>
  {/if}
{/each}
