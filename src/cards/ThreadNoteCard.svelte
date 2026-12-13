<script lang="ts" module>
  export interface ThreadAuthorMeta {
    name?: string;
    nip05?: string;
    picture?: string;
    distance?: number;
    mutualCount?: number;
  }
</script>

<script lang="ts">
  import type { NostrEvent } from "nostr-pubsub";
  import Avatar from "../ui/Avatar.svelte";
  import DistancePill from "../ui/DistancePill.svelte";
  import LongformHeader from "../ui/LongformHeader.svelte";
  import NoteActionsMenu from "../ui/NoteActionsMenu.svelte";
  import NoteEngagementBar from "../ui/NoteEngagementBar.svelte";
  import NoteMediaGrid from "../ui/NoteMediaGrid.svelte";
  import NotePoll from "../ui/NotePoll.svelte";
  import NoteRichSegments from "../ui/NoteRichSegments.svelte";
  import UserName from "../ui/UserName.svelte";
  import {
    encodeProfileRoutePath,
    encodeThreadRoutePath,
    hasActiveTextSelection,
    primeKnownEvent,
    shouldIgnorePostCardClick,
  } from "../utils/cardRouteStack";
  import { resolveDisplayName } from "../utils/coolName";
  import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
  import type { MediaModalItem } from "../utils/mediaModal";
  import {
    EMPTY_NOTE_ENGAGEMENT,
    buildIrisNoteUrl,
    formatRelativeNoteTime,
    getEventMedia,
    getSensitiveMediaWarning,
    parseNoteContent,
    type NoteEngagementSummary,
  } from "../utils/noteParser";
  import { navigate, routeLink, routerHref } from "../utils/router";
  import { graphClient } from "../worker/graphClient";

  function formatFullNoteTimestamp(createdAtSec: number): string {
    try {
      return new Date(createdAtSec * 1000).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
    } catch {
      return "";
    }
  }

  interface Props {
    event: NostrEvent;
    author?: ThreadAuthorMeta;
    variant: "ancestor" | "main" | "reply";
    engagement?: NoteEngagementSummary;
    showConnectorBelow?: boolean;
    showEmbeds?: boolean;
    active?: boolean;
    signedInPubKey?: string | null;
    canWrite?: boolean;
    following?: boolean;
    muted?: boolean;
    onToggleFollow?: (targetPubKey: string, shouldFollow: boolean) => void;
    onToggleMute?: (targetPubKey: string, shouldMute: boolean) => void;
    onRequireSignIn?: () => void;
    onOpenThread?: (event: NostrEvent) => void;
    onReplyClick: (event: NostrEvent) => void;
    onLike: (event: NostrEvent, content?: string, emojiTag?: string[]) => void;
    onRepost: (event: NostrEvent) => void;
    onZap: (event: NostrEvent, author?: ThreadAuthorMeta) => void;
    onOpenMedia: (items: MediaModalItem[], index: number) => void;
  }

  let {
    event,
    author = undefined,
    variant,
    engagement = EMPTY_NOTE_ENGAGEMENT,
    showConnectorBelow = false,
    showEmbeds = true,
    active = true,
    signedInPubKey = null,
    canWrite = false,
    following = false,
    muted = false,
    onToggleFollow = undefined,
    onToggleMute = undefined,
    onRequireSignIn = undefined,
    onOpenThread = undefined,
    onReplyClick,
    onLike,
    onRepost,
    onZap,
    onOpenMedia,
  }: Props = $props();

  const parsed = $derived(parseNoteContent(event.content, event.tags));
  const media = $derived(getEventMedia(event));
  const sensitiveWarning = $derived(getSensitiveMediaWarning(event));
  const quoteTrail = $derived([event.id.toLowerCase()]);
  const irisUrl = $derived(buildIrisNoteUrl(event));
  const threadPath = $derived(encodeThreadRoutePath(event));
  const authorPubKey = $derived(event.pubkey.toLowerCase());
  const authorLabel = $derived(
    resolveDisplayName(author?.name, authorPubKey, author?.nip05).text
  );
  const authorPath = $derived(encodeProfileRoutePath(authorPubKey));
  const timeLabel = $derived(formatRelativeNoteTime(event.created_at));
  const fullTimeLabel = $derived(formatFullNoteTimestamp(event.created_at));

  const clickable = $derived(variant !== "main" && Boolean(onOpenThread));
  const testId = $derived(
    variant === "main"
      ? "thread-main-note"
      : variant === "ancestor"
        ? "thread-ancestor-item"
        : "thread-reply-item"
  );

  function handleCardClick(e: MouseEvent) {
    if (!clickable || !onOpenThread) return;
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (shouldIgnorePostCardClick(e.target) || hasActiveTextSelection()) return;
    e.preventDefault();
    onOpenThread(event);
  }

  function handleCardKeyDown(e: KeyboardEvent) {
    if (!clickable || !onOpenThread) return;
    if (e.key !== "Enter" && e.key !== " ") return;
    if (shouldIgnorePostCardClick(e.target)) return;
    e.preventDefault();
    onOpenThread(event);
  }

  function handleTimestampClick(e: MouseEvent) {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    primeKnownEvent(event);
    navigate(threadPath);
  }
</script>

<div class="relative flex flex-col">
  <!-- svelte-ignore a11y_no_noninteractive_element_to_interactive_role, a11y_no_noninteractive_tabindex -->
  <article
    data-testid={testId}
    data-post-id={event.id.toLowerCase()}
    role={clickable ? "link" : undefined}
    tabindex={clickable ? 0 : undefined}
    aria-label={clickable ? "Open thread" : undefined}
    onclick={clickable ? handleCardClick : undefined}
    onkeydown={clickable ? handleCardKeyDown : undefined}
    class={`rounded-xl glass-card p-3 flex flex-col gap-2 transition-colors duration-150 [contain:layout_style] ${
      variant === "main"
        ? "ring-1 ring-violet-400/50 bg-slate-900/65 text-[13px]"
        : "text-xs"
    } ${
      clickable
        ? "cursor-pointer hover:border-slate-500/70 hover:bg-slate-800/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400/70"
        : ""
    }`}
  >
    <!-- Author + timestamp row -->
    <div class="flex items-center justify-between gap-2 text-[11px] text-slate-400">
      <div class="flex items-center min-w-0 flex-1">
        <a
          href={routerHref(authorPath)}
          use:routeLink={authorPath}
          data-testid={`${testId}-author`}
          data-hover-card-target
          data-hover-card-pubkey={authorPubKey}
          data-hover-card-group={`thread:${event.id}`}
          onmouseenter={() => {
            setHoveredGraphUser(authorPubKey);
            graphClient.prefetchProfileCard(authorPubKey);
          }}
          onpointerdown={() => graphClient.prefetchProfileCard(authorPubKey)}
          onmouseleave={() => clearHoveredGraphUser(authorPubKey)}
          class="inline-flex items-center gap-1.5 min-w-0 max-w-full group"
        >
          <Avatar
            width={variant === "main" ? 30 : 22}
            pubKey={authorPubKey}
            name={author?.name}
            nip05={author?.nip05}
            picture={author?.picture}
            distance={author?.distance}
            followedByFriendsCount={author?.mutualCount}
            showBadge={false}
            showTooltip={false}
            highlightInGraph={false}
          />
          <UserName
            pubKey={authorPubKey}
            name={author?.name}
            nip05={author?.nip05}
            className={`${
              variant === "main" ? "text-[13px] font-semibold" : "text-xs"
            } min-w-0 truncate`}
            highlightInGraph={false}
          />
          {#if author?.distance !== undefined}
            <DistancePill
              distance={author.distance}
              followedByFriendsCount={author.mutualCount}
            />
          {/if}
        </a>
      </div>

      <div class="flex items-center gap-1.5 shrink-0">
        {#if variant === "main"}
          <span class="text-slate-400" title={fullTimeLabel}>{timeLabel}</span>
        {:else}
          <a
            href={routerHref(threadPath)}
            onclick={handleTimestampClick}
            class="hover:text-slate-200 transition-colors"
            title={fullTimeLabel}
          >
            {timeLabel}
          </a>
        {/if}
        <NoteActionsMenu
          {event}
          {irisUrl}
          {authorLabel}
          {signedInPubKey}
          {canWrite}
          {following}
          {muted}
          {active}
          {onToggleFollow}
          {onToggleMute}
          {onRequireSignIn}
        />
      </div>
    </div>

    <LongformHeader {event} />

    <!-- Content -->
    {#if parsed.segments.length > 0}
      <div
        class={`${
          variant === "main" ? "leading-[21px] text-slate-100" : "leading-[19px] text-slate-200/95"
        } whitespace-pre-wrap break-words [overflow-wrap:anywhere]`}
      >
        <NoteRichSegments
          segments={parsed.segments}
          {active}
          showNoteEmbeds={showEmbeds}
          {quoteTrail}
          {onOpenMedia}
          {onOpenThread}
        />
      </div>
    {/if}

    <!-- Media -->
    {#if showEmbeds && media.length > 0}
      <NoteMediaGrid
        {media}
        {active}
        large={variant === "main"}
        {sensitiveWarning}
        eventId={event.id}
        {onOpenMedia}
      />
    {/if}

    <NotePoll
      {event}
      viewerPubKey={signedInPubKey}
      {canWrite}
      {active}
      {onRequireSignIn}
    />

    {#if variant === "main" && fullTimeLabel}
      <div class="text-[11px] text-slate-400/90 pt-0.5">{fullTimeLabel}</div>
    {/if}

    <NoteEngagementBar
      {engagement}
      {irisUrl}
      repliesOpen={variant === "main"}
      onToggleReplies={() => onReplyClick(event)}
      onRepost={() => onRepost(event)}
      onLike={(content, emojiTag) => onLike(event, content, emojiTag)}
      onZap={() => onZap(event, author)}
    />
  </article>

  {#if showConnectorBelow}
    <div class="h-3 pl-6 flex items-stretch pointer-events-none" aria-hidden="true">
      <div class="w-0.5 bg-slate-600/65 rounded-full"></div>
    </div>
  {/if}
</div>
