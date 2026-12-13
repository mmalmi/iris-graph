<script lang="ts">
  import type { NostrEvent } from "nostr-pubsub";
  import { tick, untrack } from "svelte";
  import Avatar from "./Avatar.svelte";
  import DistancePill from "./DistancePill.svelte";
  import NoteRichSegments from "./NoteRichSegments.svelte";
  import UserName from "./UserName.svelte";
  import { encodeProfileRoutePath } from "../utils/cardRouteStack";
  import { resolveDisplayName } from "../utils/coolName";
  import { computeHoverCardPosition, isHoverCardAnchorVisible } from "../utils/hoverCard";
  import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
  import { portal } from "../utils/infiniteScroll";
  import { requestMissingProfiles } from "../utils/liveNostr";
  import { parseNoteContent } from "../utils/noteParser";
  import { areProfileSummariesEqual } from "../utils/profileStability";
  import { routerHref } from "../utils/router";
  import { graphClient } from "../worker/graphClient";
  import type { ProfileEntry, ProfileSummary } from "../worker/protocol";

  const HEX_64 = /^[0-9a-f]{64}$/;
  const VIEWPORT_PADDING = 12;
  const CARD_GAP = 10;
  const MAX_WIDTH = 340;
  const MIN_WIDTH = 264;

  interface Props {
    anchor: HTMLElement;
    pubKey: string;
    currentUser: string;
    signedInPubKey?: string | null;
    canWrite?: boolean;
    following?: boolean;
    ready?: boolean;
    graphVersion?: number;
    onToggleFollow?: (targetPubKey: string, shouldFollow: boolean) => void;
    onOpenProfile?: (pubKey: string) => void;
    onOpenThread?: (event: NostrEvent) => void;
    onPointerEnter?: () => void;
    onPointerLeave?: () => void;
    onClose?: () => void;
  }

  let {
    anchor,
    pubKey,
    currentUser,
    signedInPubKey = null,
    canWrite = false,
    following = false,
    ready = false,
    graphVersion = 0,
    onToggleFollow = undefined,
    onOpenProfile = undefined,
    onOpenThread = undefined,
    onPointerEnter = undefined,
    onPointerLeave = undefined,
    onClose = undefined,
  }: Props = $props();

  const pk = $derived(pubKey.toLowerCase());
  const normalizedCurrentUser = $derived(currentUser.toLowerCase());
  const normalizedSignedIn = $derived(signedInPubKey?.toLowerCase() ?? null);
  const viewingAsSignedIn = $derived(
    !normalizedSignedIn || normalizedCurrentUser === normalizedSignedIn
  );
  const profilePath = $derived(encodeProfileRoutePath(pk));

  let summary = $state<ProfileSummary | null>(
    untrack(() => (ready ? graphClient.getCachedProfileSummary(pubKey.toLowerCase()) ?? null : null))
  );
  let liveProfile = $state<ProfileEntry | undefined>(
    untrack(() => graphClient.getKnownProfile(pubKey.toLowerCase()))
  );
  let followHovered = $state(false);
  let cardEl = $state<HTMLElement | null>(null);
  let positioned = $state(false);
  let left = $state(VIEWPORT_PADDING);
  let top = $state(VIEWPORT_PADDING);
  let width = $state(MAX_WIDTH);
  let positionGen = 0;

  // Synchronously resolve cached profile & graph hints so Frame 0 has zero placeholder flash.
  const cachedSummary = $derived(ready ? graphClient.getCachedProfileSummary(pk) : undefined);
  const activeSummary = $derived(
    summary !== null && summary.pubKey === pk ? summary : (cachedSummary ?? null)
  );
  const knownGraphHint = $derived(ready ? graphClient.getKnownGraphHint(pk) : undefined);
  const knownProfile = $derived(graphClient.getKnownProfile(pk));
  const activeLiveProfile = $derived(liveProfile?.pubKey === pk ? liveProfile : undefined);

  const effectiveName = $derived(
    activeLiveProfile?.name || activeSummary?.profile.name || knownProfile?.name || ""
  );
  const effectiveNip05 = $derived(
    activeLiveProfile?.nip05 ?? activeSummary?.profile.nip05 ?? knownProfile?.nip05
  );
  const effectivePicture = $derived(
    activeLiveProfile?.picture ?? activeSummary?.profile.picture ?? knownProfile?.picture
  );
  const effectiveAbout = $derived(
    activeLiveProfile?.about ?? activeSummary?.profile.about ?? knownProfile?.about ?? ""
  );
  const effectiveDistance = $derived(
    activeSummary?.distance ??
      knownGraphHint?.distance ??
      (pk === normalizedCurrentUser ? 0 : undefined)
  );
  const effectiveMutualCount = $derived(
    activeSummary?.followedByFriendsCount ?? knownGraphHint?.followedByFriendsCount ?? 0
  );
  const effectiveFollowingCount = $derived(
    activeSummary?.followingCount ?? knownGraphHint?.followingCount
  );
  const effectiveFollowerCount = $derived(
    activeSummary?.followerCount ?? knownGraphHint?.followerCount
  );

  const displayName = $derived(resolveDisplayName(effectiveName, pk, effectiveNip05).text);
  const showFollowButton = $derived(
    Boolean(normalizedSignedIn && canWrite && onToggleFollow && pk !== normalizedSignedIn)
  );

  const aboutTrimmed = $derived(effectiveAbout.trim());
  const aboutSegments = $derived(
    aboutTrimmed
      ? parseNoteContent(aboutTrimmed.slice(0, 600), undefined, { liftMedia: false }).segments
      : []
  );

  const followedByList = $derived(
    pk !== normalizedCurrentUser ? (activeSummary?.followedByFriends ?? []) : []
  );
  const followedByTotal = $derived(
    pk !== normalizedCurrentUser ? effectiveMutualCount : 0
  );
  const followedByAvatars = $derived(followedByList.slice(0, 3));
  const followedByNames = $derived(
    followedByList.slice(0, 2).map((friend) => {
      const known = graphClient.getKnownProfile(friend.pubKey);
      return resolveDisplayName(
        known?.name || friend.name,
        friend.pubKey,
        known?.nip05 ?? friend.nip05
      ).text;
    })
  );
  const followedBySummaryText = $derived.by(() => {
    if (followedByTotal <= 0) return "";
    if (followedByNames.length > 0) {
      const rest = followedByTotal - followedByNames.length;
      return rest > 0
        ? `Followed by ${followedByNames.join(", ")} and ${rest.toLocaleString()} other${rest === 1 ? "" : "s"}`
        : `Followed by ${followedByNames.join(", ")}`;
    }
    const noun = followedByTotal === 1 ? "person" : "people";
    return viewingAsSignedIn
      ? `Followed by ${followedByTotal.toLocaleString()} ${noun} you follow`
      : `Followed by ${followedByTotal.toLocaleString()} ${noun} in this view`;
  });

  const followsViewer = $derived(
    Boolean(
      viewingAsSignedIn &&
        activeSummary &&
        pk !== normalizedCurrentUser &&
        activeSummary.isFollowingRoot
    )
  );
  const hasCounts = $derived(
    (effectiveFollowingCount ?? 0) > 0 || (effectiveFollowerCount ?? 0) > 0
  );

  $effect(() => {
    void pk;
    void following;
    followHovered = false;
  });

  // Load full profile summary (mutual friends list, follows-you flag, counts) from graph worker.
  $effect(() => {
    void graphVersion;
    if (!ready) return;
    const targetPk = pk;
    let cancelled = false;
    const cached = graphClient.getCachedProfileSummary(targetPk);
    if (cached && !areProfileSummariesEqual(untrack(() => summary), cached)) {
      summary = cached;
    }
    graphClient
      .getProfileSummary(targetPk)
      .then((res) => {
        if (!cancelled && !areProfileSummariesEqual(untrack(() => summary), res)) {
          summary = res;
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  });

  // Stay synced with live kind 0 profile updates and fetch missing bio once per session.
  $effect(() => {
    const targetPk = pk;
    liveProfile = graphClient.getKnownProfile(targetPk);
    return graphClient.subscribeProfiles((profile) => {
      if (profile.pubKey === targetPk) {
        liveProfile = profile;
      }
    });
  });

  $effect(() => {
    const targetPk = pk;
    if (aboutTrimmed || !HEX_64.test(targetPk)) return;
    if (graphClient.isProfileRecentlyChecked(targetPk)) return;
    requestMissingProfiles([targetPk], (profile) => {
      void graphClient.upsertProfile(profile);
    });
  });

  async function positionCard(): Promise<void> {
    const gen = ++positionGen;
    if (typeof window === "undefined") return;
    width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, window.innerWidth - VIEWPORT_PADDING * 2));
    await tick();
    const card = cardEl;
    if (!card || gen !== positionGen) return;
    if (!isHoverCardAnchorVisible(anchor)) {
      onClose?.();
      return;
    }
    const anchorRect = anchor.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    const pos = computeHoverCardPosition({
      anchorRect,
      cardWidth: cardRect.width || width,
      cardHeight: cardRect.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      padding: VIEWPORT_PADDING,
      gap: CARD_GAP,
    });
    left = pos.left;
    top = pos.top;
    positioned = true;
  }

  // Re-anchor whenever content height changes (e.g., bio or mutuals arrive asynchronously).
  $effect(() => {
    void anchor;
    void aboutTrimmed;
    void followedBySummaryText;
    void followsViewer;
    void hasCounts;
    void positionCard();
  });

  $effect(() => {
    const card = cardEl;
    if (!card || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      void positionCard();
    });
    ro.observe(card);
    return () => ro.disconnect();
  });

  // Reposition on scroll/resize, and capture Escape so only the hovercard dismisses.
  $effect(() => {
    if (typeof window === "undefined") return;
    const reposition = () => void positionCard();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      const targetAnchor = anchor;
      const shouldRestoreFocus = Boolean(cardEl?.contains(document.activeElement));
      onClose?.();
      if (shouldRestoreFocus && targetAnchor.isConnected) {
        targetAnchor.focus({ preventScroll: true });
      }
    };
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      positionGen += 1;
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("keydown", onKeyDown, true);
      clearHoveredGraphUser(pk);
    };
  });

  function handleOpenProfile(e: MouseEvent) {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onClose?.();
    onOpenProfile?.(pk);
  }

  function handleCardClick(e: MouseEvent) {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const target = e.target instanceof Element ? e.target.closest("a") : null;
    if (target && target.dataset.testid !== "profile-hover-link") {
      onClose?.();
    }
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<aside
  bind:this={cardEl}
  use:portal
  data-testid="profile-hover-card"
  data-positioned={positioned ? "true" : "false"}
  aria-label={`Profile preview for ${displayName}`}
  onpointerenter={() => {
    setHoveredGraphUser(pk);
    onPointerEnter?.();
  }}
  onpointerleave={() => {
    clearHoveredGraphUser(pk);
    onPointerLeave?.();
  }}
  onclick={handleCardClick}
  class="fixed z-[70] rounded-2xl border glass-popover p-3.5 text-slate-100 shadow-2xl"
  style={`left:${left}px;top:${top}px;width:${width}px;opacity:${positioned ? 1 : 0};`}
>
  <div class="flex min-w-0 items-center justify-between gap-2.5">
    <a
      data-testid="profile-hover-link"
      href={routerHref(profilePath)}
      onclick={handleOpenProfile}
      onpointerdown={() => graphClient.prefetchProfileCard(pk)}
      class="flex min-w-0 flex-1 items-center gap-2.5 group"
    >
      <Avatar
        width={46}
        pubKey={pk}
        name={effectiveName || undefined}
        nip05={effectiveNip05}
        picture={effectivePicture}
        distance={effectiveDistance}
        followedByFriendsCount={effectiveMutualCount}
        showBadge={true}
        showTooltip={false}
        highlightInGraph={false}
        loading="eager"
      />
      <div class="flex min-w-0 items-center gap-1.5">
        <UserName
          pubKey={pk}
          name={effectiveName || undefined}
          nip05={effectiveNip05}
          className="truncate text-sm leading-tight"
          realClassName="font-semibold text-white group-hover:underline"
          placeholderClassName="italic font-normal text-slate-300 group-hover:underline"
          highlightInGraph={false}
        />
        {#if effectiveDistance !== undefined && effectiveDistance >= 3 && effectiveDistance < 1000}
          <DistancePill
            distance={effectiveDistance}
            followedByFriendsCount={effectiveMutualCount}
          />
        {/if}
      </div>
    </a>

    {#if showFollowButton}
      <button
        type="button"
        data-testid="profile-hover-follow"
        onmouseenter={() => {
          followHovered = true;
        }}
        onmouseleave={() => {
          followHovered = false;
        }}
        onclick={() => {
          followHovered = false;
          onToggleFollow?.(pk, !following);
        }}
        class={`shrink-0 inline-flex items-center justify-center min-w-[84px] px-3 py-1.5 rounded-full border text-xs font-semibold transition-colors cursor-pointer select-none ${
          following
            ? followHovered
              ? "bg-rose-500/25 border-rose-400/60 text-rose-100"
              : "bg-slate-800/80 border-slate-500/70 text-slate-100"
            : "bg-violet-500/35 hover:bg-violet-500/45 border-violet-400/60 text-white"
        }`}
      >
        {following ? (followHovered ? "Unfollow" : "Following") : "Follow"}
      </button>
    {/if}
  </div>

  {#if aboutSegments.length > 0}
    <div
      data-testid="profile-hover-about"
      class="mt-2.5 line-clamp-4 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-xs leading-[18px] text-slate-300/90"
    >
      <NoteRichSegments
        segments={aboutSegments}
        compact={true}
        showNoteEmbeds={false}
        showMentionHoverCard={false}
        {onOpenThread}
      />
    </div>
  {/if}

  {#if hasCounts}
    <div
      data-testid="profile-hover-counts"
      class="mt-2.5 flex items-center gap-3 text-[11px] text-slate-400 tabular-nums select-none"
    >
      <span>
        <b class="font-semibold text-slate-100">{(effectiveFollowingCount ?? 0).toLocaleString()}</b>
        {" "}Following
      </span>
      <span>
        <b class="font-semibold text-slate-100">{(effectiveFollowerCount ?? 0).toLocaleString()}</b>
        {" "}Followers
      </span>
    </div>
  {/if}

  {#if followedBySummaryText || followsViewer}
    <div class="mt-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[11px] text-slate-300/85 select-none">
      {#if followedBySummaryText}
        <span data-testid="profile-hover-followed-by" class="flex min-w-0 items-center gap-1.5">
          {#if followedByAvatars.length > 0}
            <span class="flex shrink-0 -space-x-1.5">
              {#each followedByAvatars as friend (friend.pubKey)}
                <span class="rounded-full ring-2 ring-[#0c1120]">
                  <Avatar
                    width={20}
                    pubKey={friend.pubKey}
                    name={friend.name}
                    nip05={friend.nip05}
                    picture={friend.picture}
                    showBadge={false}
                    showTooltip={false}
                    highlightInGraph={false}
                  />
                </span>
              {/each}
            </span>
          {/if}
          <span class="min-w-0 truncate">{followedBySummaryText}</span>
        </span>
      {/if}
      {#if followsViewer}
        <span
          data-testid="profile-hover-follows-you"
          class="shrink-0 rounded-full bg-amber-500/20 border border-amber-400/45 px-2 py-0.5 text-[10.5px] font-medium text-amber-200"
        >
          Follows you
        </span>
      {/if}
    </div>
  {/if}
</aside>
