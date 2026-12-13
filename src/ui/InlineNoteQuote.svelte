<script lang="ts">
  import type { NostrEvent } from "nostr-pubsub";
  import Avatar from "./Avatar.svelte";
  import DistancePill from "./DistancePill.svelte";
  import LongformHeader from "./LongformHeader.svelte";
  import NoteMediaGrid from "./NoteMediaGrid.svelte";
  import NotePoll from "./NotePoll.svelte";
  import NoteRichSegments from "./NoteRichSegments.svelte";
  import UserName from "./UserName.svelte";
  import {
    encodeProfileRoutePath,
    encodeThreadRoutePath,
    hasActiveTextSelection,
    primeKnownEvent,
  } from "../utils/cardRouteStack";
  import { canWriteAccount } from "../utils/auth";
  import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
  import type { MediaModalItem } from "../utils/mediaModal";
  import {
    formatRelativeNoteTime,
    getEventMedia,
    getSensitiveMediaWarning,
    parseNoteContent,
  } from "../utils/noteParser";
  import {
    getCachedReferencedNote,
    watchReferencedNote,
    type ReferencedNoteResult,
  } from "../utils/referencedNotes";
  import { navigate, routeLink, routerHref } from "../utils/router";
  import { authState } from "../utils/stores";
  import { graphClient } from "../worker/graphClient";

  const COLLAPSED_MAX_HEIGHT_PX = 188;

  interface Props {
    bech32: string;
    label: string;
    irisUrl: string;
    relaysHint?: readonly string[];
    quoteTrail?: readonly string[];
    active?: boolean;
    onOpenMedia?: (items: MediaModalItem[], index: number) => void;
    onOpenThread?: (event: NostrEvent) => void;
  }

  let {
    bech32,
    label,
    irisUrl,
    relaysHint = undefined,
    quoteTrail = [],
    active = true,
    onOpenMedia = undefined,
    onOpenThread = undefined,
  }: Props = $props();

  let quoteState = $state<ReferencedNoteResult>({
    status: "loading",
    event: null,
  });
  let expanded = $state(false);
  let canExpand = $state(false);
  let bodyEl = $state<HTMLDivElement | null>(null);

  const syncCached = $derived(getCachedReferencedNote(bech32));
  const resolvedEvent = $derived(quoteState.event ?? syncCached);
  const effectiveStatus = $derived<ReferencedNoteResult["status"]>(
    resolvedEvent ? "found" : quoteState.status
  );

  $effect(() => {
    const ref = bech32;
    const isAct = active;
    const hints = relaysHint;
    expanded = false;
    canExpand = false;

    const cached = getCachedReferencedNote(ref);
    if (cached) {
      quoteState = { status: "found", event: cached };
      return;
    }
    quoteState = { status: "loading", event: null };
    if (!isAct || !ref) return;

    return watchReferencedNote(
      ref,
      (res) => {
        quoteState = res;
      },
      { relaysHint: hints }
    );
  });

  const parsed = $derived(
    resolvedEvent ? parseNoteContent(resolvedEvent.content, resolvedEvent.tags) : null
  );
  const media = $derived(resolvedEvent ? getEventMedia(resolvedEvent).slice(0, 2) : []);
  const sensitiveWarning = $derived(
    resolvedEvent ? getSensitiveMediaWarning(resolvedEvent) : null
  );
  const authorPubKey = $derived(resolvedEvent?.pubkey.toLowerCase() ?? "");
  const authorSummary = $derived(
    authorPubKey ? graphClient.getCachedProfileSummary(authorPubKey) : undefined
  );
  const authorPath = $derived(authorPubKey ? encodeProfileRoutePath(authorPubKey) : "/");
  const timeLabel = $derived(
    resolvedEvent ? formatRelativeNoteTime(resolvedEvent.created_at) : ""
  );
  const nextTrail = $derived(
    resolvedEvent
      ? [...quoteTrail, bech32.toLowerCase(), resolvedEvent.id.toLowerCase()]
      : [...quoteTrail, bech32.toLowerCase()]
  );
  const fallbackRoutePath = $derived(
    /^(?:note1|nevent1|naddr1)/i.test(bech32) ? `/${bech32}` : null
  );

  $effect(() => {
    const el = bodyEl;
    const ev = resolvedEvent;
    const exp = expanded;
    if (!el || !ev || exp) return;
    const check = () => {
      canExpand = el.scrollHeight > COLLAPSED_MAX_HEIGHT_PX + 10;
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  });

  function openQuotedTarget(e: MouseEvent | KeyboardEvent) {
    if (e instanceof MouseEvent) {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (hasActiveTextSelection()) return;
    }
    if (e.target instanceof Element) {
      const interactive = e.target.closest(
        "a, button, input, textarea, select, summary, video, audio, iframe, label, [data-note-no-thread-nav]"
      );
      if (interactive && interactive !== e.currentTarget) return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (resolvedEvent) {
      primeKnownEvent(resolvedEvent);
      if (onOpenThread) {
        onOpenThread(resolvedEvent);
      } else {
        navigate(encodeThreadRoutePath(resolvedEvent));
      }
    } else if (fallbackRoutePath) {
      navigate(fallbackRoutePath);
    }
  }
</script>

{#if effectiveStatus === "not-found"}
  {#if fallbackRoutePath}
    <a
      href={routerHref(fallbackRoutePath)}
      use:routeLink={fallbackRoutePath}
      data-note-no-thread-nav
      data-testid="note-inline-quote-fallback"
      class="inline-flex items-center gap-1 px-1.5 py-0.5 mx-0.5 rounded-md bg-slate-800/75 border border-slate-700/70 text-[11px] text-violet-300 hover:text-violet-200 hover:border-violet-400/50 transition-colors"
    >
      {label}
    </a>
  {:else}
    <a
      href={irisUrl}
      target="_blank"
      rel="noopener noreferrer"
      data-note-no-thread-nav
      data-testid="note-inline-quote-fallback"
      class="inline-flex items-center gap-1 px-1.5 py-0.5 mx-0.5 rounded-md bg-slate-800/75 border border-slate-700/70 text-[11px] text-violet-300 hover:text-violet-200 hover:border-violet-400/50 transition-colors"
    >
      {label}
    </a>
  {/if}
{:else}
  <!-- svelte-ignore a11y_no_noninteractive_element_to_interactive_role, a11y_no_noninteractive_tabindex -->
  <div
    data-note-no-thread-nav
    data-testid="note-inline-quote"
    data-quote-status={effectiveStatus}
    data-quote-id={resolvedEvent?.id ?? undefined}
    role="link"
    tabindex={0}
    aria-label="Open quoted post"
    onclick={openQuotedTarget}
    onkeydown={(e) => {
      if (e.key === "Enter" || e.key === " ") {
        openQuotedTarget(e);
      }
    }}
    class="relative my-1.5 block w-full min-w-0 rounded-xl bg-slate-900/65 hover:bg-slate-800/70 border border-slate-700/65 hover:border-slate-600/80 p-2.5 text-left whitespace-normal transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400/70"
  >
    {#if resolvedEvent && parsed}
      <div
        bind:this={bodyEl}
        class={`flex flex-col gap-1.5 min-w-0 ${
          !expanded ? "max-h-[188px] overflow-hidden" : ""
        }`}
      >
        <div class="flex items-center justify-between gap-2 text-[10.5px] text-slate-400">
          <div class="flex items-center min-w-0 flex-1">
            <a
              href={routerHref(authorPath)}
              use:routeLink={authorPath}
              data-testid="inline-quote-author"
              data-hover-card-target
              data-hover-card-pubkey={authorPubKey}
              data-hover-card-group={`quote:${resolvedEvent.id}`}
              onmouseenter={() => {
                setHoveredGraphUser(authorPubKey);
                graphClient.prefetchProfileCard(authorPubKey);
              }}
              onpointerdown={() => graphClient.prefetchProfileCard(authorPubKey)}
              onmouseleave={() => clearHoveredGraphUser(authorPubKey)}
              class="inline-flex items-center gap-1.5 min-w-0 max-w-full group"
            >
              <Avatar
                width={18}
                pubKey={authorPubKey}
                name={authorSummary?.profile.name}
                nip05={authorSummary?.profile.nip05}
                picture={authorSummary?.profile.picture}
                distance={authorSummary?.distance}
                followedByFriendsCount={authorSummary?.followedByFriendsCount}
                showBadge={false}
                showTooltip={false}
                highlightInGraph={false}
              />
              <UserName
                pubKey={authorPubKey}
                name={authorSummary?.profile.name}
                nip05={authorSummary?.profile.nip05}
                className="text-[11px] min-w-0 truncate"
                highlightInGraph={false}
              />
              {#if authorSummary?.distance !== undefined}
                <DistancePill
                  distance={authorSummary.distance}
                  followedByFriendsCount={authorSummary.followedByFriendsCount}
                />
              {/if}
            </a>
          </div>
          <span class="shrink-0 text-slate-400 tabular-nums">{timeLabel}</span>
        </div>

        <LongformHeader event={resolvedEvent} compact={true} showSummary={false} />

        {#if parsed.segments.length > 0}
          <div class="text-[11.5px] leading-[17px] text-slate-200/90 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
            <NoteRichSegments
              segments={parsed.segments}
              {active}
              quoteTrail={nextTrail}
              {onOpenMedia}
              {onOpenThread}
            />
          </div>
        {/if}

        {#if media.length > 0}
          <NoteMediaGrid
            {media}
            {active}
            compact={true}
            {sensitiveWarning}
            eventId={resolvedEvent.id}
            {onOpenMedia}
          />
        {/if}

        <NotePoll
          event={resolvedEvent}
          viewerPubKey={$authState.activeAccount?.pubkey ?? null}
          canWrite={canWriteAccount($authState.activeAccount, $authState.extensionPending)}
          compact={true}
          {active}
        />
      </div>

      {#if !expanded && canExpand}
        <div
          aria-hidden="true"
          class="pointer-events-none absolute inset-x-0 bottom-0 h-12 rounded-b-xl bg-gradient-to-t from-slate-900/95 via-slate-900/70 to-transparent"
        ></div>
        <button
          type="button"
          data-testid="note-inline-quote-expand"
          onclick={(e) => {
            e.stopPropagation();
            expanded = true;
          }}
          class="absolute bottom-1.5 left-1/2 -translate-x-1/2 px-2.5 py-0.5 rounded-full bg-slate-800/90 hover:bg-slate-700/95 border border-slate-600/70 text-[10.5px] font-medium text-slate-100 transition-colors cursor-pointer"
        >
          Show more
        </button>
      {/if}
    {:else}
      <div class="delayed-loading flex items-center gap-2 text-[11px] text-slate-400 py-0.5">
        <span class="w-4 h-4 rounded-full bg-slate-700/60 shrink-0 animate-pulse" aria-hidden="true"></span>
        <span class="truncate">Loading quoted post…</span>
      </div>
    {/if}
  </div>
{/if}
