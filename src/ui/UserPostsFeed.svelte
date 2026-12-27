<script lang="ts" module>
  import type { NostrEvent } from "nostr-pubsub";

  export type ProfileFeedTab = "for-you" | "latest" | "posts" | "replies" | "reposts" | "likes" | "you";
  type FeedStreamKey = "notes" | "reposts" | "likes" | "you";

  interface StreamBucket {
    events: NostrEvent[];
    deferredNewer: NostrEvent[];
    oldestTs: number | null;
    hasMore: boolean;
    loaded: boolean;
  }

  type ProfileBuckets = Record<FeedStreamKey, StreamBucket> & {
    youViewerPubKey: string | null;
  };

  const MAX_CACHED_PROFILES = 20;
  const profileFeedCache = new Map<string, ProfileBuckets>();

  function createEmptyBucket(): StreamBucket {
    return { events: [], deferredNewer: [], oldestTs: null, hasMore: true, loaded: false };
  }

  function createEmptyProfileBuckets(): ProfileBuckets {
    return {
      notes: createEmptyBucket(),
      reposts: createEmptyBucket(),
      likes: createEmptyBucket(),
      you: createEmptyBucket(),
      youViewerPubKey: null,
    };
  }

  function getOrCreateProfileBuckets(pubKey: string): ProfileBuckets {
    const existing = profileFeedCache.get(pubKey);
    if (existing) {
      profileFeedCache.delete(pubKey);
      profileFeedCache.set(pubKey, existing);
      return existing;
    }
    if (profileFeedCache.size >= MAX_CACHED_PROFILES) {
      const oldest = profileFeedCache.keys().next().value;
      if (oldest !== undefined) profileFeedCache.delete(oldest);
    }
    const fresh = createEmptyProfileBuckets();
    profileFeedCache.set(pubKey, fresh);
    return fresh;
  }

  function mergeSortedEvents(existing: NostrEvent[], incoming: NostrEvent[]): NostrEvent[] {
    if (incoming.length === 0) return existing;
    const byId = new Map<string, NostrEvent>();
    for (const ev of existing) byId.set(ev.id.toLowerCase(), ev);
    for (const ev of incoming) byId.set(ev.id.toLowerCase(), ev);
    return Array.from(byId.values()).sort((a, b) =>
      b.created_at !== a.created_at ? b.created_at - a.created_at : a.id.localeCompare(b.id)
    );
  }
</script>

<script lang="ts">
  import FeedMediaGrid from "./FeedMediaGrid.svelte";
  import FeedPageChunk from "./FeedPageChunk.svelte";
  import HorizontalScrollArrows from "./HorizontalScrollArrows.svelte";
  import UserPostItem, { type PostContextBadge } from "./UserPostItem.svelte";
  import type { ZapModalTarget } from "./ZapModal.svelte";
  import { horizontalWheelScroll, infiniteScrollSentinel } from "../utils/infiniteScroll";
  import {
    groupStableFeedPages,
    mergeFeedEventsWithoutViewportShift,
  } from "../utils/feedStability";
  import {
    MAX_FEED_AUTHORS_PER_REQ,
    fetchAuthorsPostsPage,
    fetchEventById,
    fetchEventsByIds,
    fetchNoteEngagementEvents,
    fetchProfileInteractionsPage,
    fetchTopicEventsPage,
    fetchUserPostsPage,
    normalizeFeedAuthors,
    subscribeLocalPostedNotes,
  } from "../utils/liveNostr";
  import { expandTopicSearchTags } from "../utils/clusterTopicLabeler";
  import {
    forYouLinearVersion,
    getForYouPersonalScores,
    recordForYouEngagement,
    syncForYouLinear,
  } from "../utils/forYouLinearStore";
  import { rankForYouPosts } from "../utils/forYouRanker";
  import { untrack } from "svelte";
  import {
    readStoredFeedViewMode,
    saveStoredFeedViewMode,
    type FeedViewMode,
  } from "../utils/mediaGrid";
  import type { MediaModalItem } from "../utils/mediaModal";
  import {
    MAX_QUERIED_ENGAGEMENTS,
    cacheTargetEvent,
    engagementCache,
    getActiveEngagementScopeKey,
    queriedEngagementIds,
    queriedThreadReplyIds,
    rememberBoundedId,
    resetEngagementCachesForScope,
    resolveViewerEngagement,
    subscribeEngagementCache,
    summarizeSocialGraphEngagements,
    targetEventCache,
    upsertCachedEngagement,
    type FocusedPostRequest,
    type PostAuthorMeta,
  } from "../utils/noteEngagementCache";
  import {
    EMPTY_NOTE_ENGAGEMENT,
    eventHasMedia,
    extractEmbeddedRepostEvent,
    extractReactionDisplay,
    extractReferencedEventId,
    isReplyEvent,
  } from "../utils/noteParser";
  import { appSettings, graphStatus } from "../utils/stores";
  import { graphClient } from "../worker/graphClient";

  const INITIAL_NOTES_PAGE_SIZE = 20;
  const NEXT_NOTES_PAGE_SIZE = 24;
  const INITIAL_CLUSTER_NOTES_PAGE_SIZE = 60;
  const NEXT_CLUSTER_NOTES_PAGE_SIZE = 48;
  const INITIAL_MEDIA_NOTES_PAGE_SIZE = 56;
  const NEXT_MEDIA_NOTES_PAGE_SIZE = 64;
  const INITIAL_INTERACTION_PAGE_SIZE = 16;
  const NEXT_INTERACTION_PAGE_SIZE = 20;
  const ENGAGEMENT_BATCH_SIZE = 20;
  const MAX_CONSECUTIVE_EMPTY_FILTER_PAGES = 3;
  const MAX_CONSECUTIVE_EMPTY_MEDIA_PAGES = 4;
  const FEED_PAGE_CHUNK_SIZE = 16;
  const INITIAL_FEED_COALESCE_MS = 140;
  const MEDIA_GRID_SKELETON_TILES = Array.from({ length: 9 }, (_, i) => i);

  const NOTES_KINDS = [1, 20, 21, 22, 1068] as const;
  const REPOST_KINDS = [6, 16] as const;
  const LIKE_KINDS = [7] as const;

  const BASE_PROFILE_FEED_TABS: readonly { id: Exclude<ProfileFeedTab, "you">; label: string }[] = [
    { id: "posts", label: "Posts" },
    { id: "replies", label: "Replies" },
    { id: "reposts", label: "Reposts" },
    { id: "likes", label: "Likes" },
  ];

  const CLUSTER_FEED_TABS: readonly { id: "for-you" | "latest"; label: string }[] = [
    { id: "for-you", label: "For You" },
    { id: "latest", label: "Latest" },
  ];

  function tabToStream(tab: ProfileFeedTab): FeedStreamKey {
    if (tab === "reposts") return "reposts";
    if (tab === "likes") return "likes";
    if (tab === "you") return "you";
    return "notes";
  }

  function streamKinds(stream: FeedStreamKey): readonly number[] {
    if (stream === "reposts") return REPOST_KINDS;
    if (stream === "likes") return LIKE_KINDS;
    return NOTES_KINDS;
  }

  function countTabMatches(
    tab: ProfileFeedTab,
    events: NostrEvent[],
    requireMedia = false
  ): number {
    if (tab === "posts" || tab === "for-you" || tab === "latest") {
      let c = 0;
      for (const ev of events) {
        if (ev.kind === 1111 || isReplyEvent(ev.tags)) continue;
        if (requireMedia && !eventHasMedia(ev)) continue;
        c++;
      }
      return c;
    }
    if (tab === "replies") {
      let c = 0;
      for (const ev of events) {
        if (ev.kind !== 1111 && !isReplyEvent(ev.tags)) continue;
        if (requireMedia && !eventHasMedia(ev)) continue;
        c++;
      }
      return c;
    }
    if (requireMedia) {
      let c = 0;
      for (const ev of events) if (eventHasMedia(ev)) c++;
      return c;
    }
    return events.length;
  }

  interface FeedDisplayItem {
    key: string;
    event: NostrEvent;
    contextBadge?: PostContextBadge;
  }

  interface Props {
    pubKey?: string;
    authors?: readonly string[];
    topicTag?: string;
    feedKey?: string;
    mode?: "profile" | "cluster" | "topic";
    authorHints?: ReadonlyMap<string, PostAuthorMeta>;
    active?: boolean;
    author?: PostAuthorMeta;
    focusedPost?: FocusedPostRequest | null;
    viewerPubKey?: string | null;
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
    onOpenMedia?: (items: MediaModalItem[], index: number) => void;
    onOpenZap?: (target: ZapModalTarget) => void;
    onOpenThread?: (event: NostrEvent) => void;
    lastPaidZap?: { noteId: string; amountSats: number; seq: number } | null;
    onRequireSignIn?: () => void;
  }

  let {
    pubKey = "",
    authors = undefined,
    topicTag = "",
    feedKey = undefined,
    mode = "profile",
    authorHints = undefined,
    active = true,
    author = undefined,
    focusedPost = null,
    viewerPubKey = null,
    signedInPubKey = null,
    canWrite = false,
    viewerFollowedSet = undefined,
    viewerMutedSet = undefined,
    onToggleFollow = undefined,
    onToggleMute = undefined,
    onLikePost = undefined,
    onRepostPost = undefined,
    onReplyPost = undefined,
    onOpenMedia = undefined,
    onOpenZap = undefined,
    onOpenThread = undefined,
    lastPaidZap = null,
    onRequireSignIn = undefined,
  }: Props = $props();

  const isClusterMode = $derived(mode === "cluster");
  const isTopicMode = $derived(mode === "topic");
  const isMultiAuthorMode = $derived(isClusterMode || isTopicMode);
  const normalizedPubKey = $derived(pubKey.trim().toLowerCase());
  const normalizedTopicTag = $derived(topicTag.trim().replace(/^#+/, "").toLowerCase());
  const topicSearchTags = $derived(
    isTopicMode && normalizedTopicTag ? expandTopicSearchTags(normalizedTopicTag) : []
  );
  const normalizedAuthors = $derived(
    isClusterMode ? normalizeFeedAuthors(authors ?? [], MAX_FEED_AUTHORS_PER_REQ) : []
  );
  const clusterAuthorSet = $derived(isClusterMode ? new Set(normalizedAuthors) : null);
  const topicTagSet = $derived(isTopicMode ? new Set(topicSearchTags) : null);
  const graphReady = $derived($graphStatus.ready);
  const engagementScopeKey = $derived(
    `${graphReady ? 1 : 0}:${$graphStatus.root.toLowerCase()}:${$graphStatus.datasetTier}:${$appSettings.showOvermuted ? 1 : 0}`
  );
  const cacheScopeKey = $derived(
    isTopicMode
      ? `${feedKey?.trim() || (normalizedTopicTag ? `topic:${normalizedTopicTag}` : "topic:empty")}:${engagementScopeKey}:${$graphStatus.layoutVersion}`
      : isClusterMode
        ? feedKey?.trim() ||
            `cluster:${normalizedAuthors.length}:${normalizedAuthors[0] ?? ""}:${normalizedAuthors[normalizedAuthors.length - 1] ?? ""}`
        : normalizedPubKey
  );
  const canQueryFeed = $derived(
    isTopicMode
      ? graphReady && topicSearchTags.length > 0
      : isClusterMode
        ? normalizedAuthors.length > 0
        : Boolean(normalizedPubKey)
  );
  const normalizedViewer = $derived(signedInPubKey?.toLowerCase() ?? null);
  const youPubKey = $derived((viewerPubKey ?? signedInPubKey)?.toLowerCase() ?? null);
  const showYouTab = $derived(
    !isMultiAuthorMode && Boolean(youPubKey && youPubKey !== normalizedPubKey)
  );
  const visibleTabs = $derived<readonly { id: ProfileFeedTab; label: string }[]>(
    isMultiAuthorMode
      ? CLUSTER_FEED_TABS
      : showYouTab
        ? [...BASE_PROFILE_FEED_TABS, { id: "you", label: "You" }]
        : BASE_PROFILE_FEED_TABS
  );

  const EMPTY_FOLLOWS: ReadonlySet<string> = new Set();
  let activeTab = $state<ProfileFeedTab>(
    untrack(() => mode) === "profile" ? "posts" : "for-you"
  );
  let feedView = $state<FeedViewMode>("feed");
  let buckets = $state<ProfileBuckets>(createEmptyProfileBuckets());
  let loadingStreams = $state<Record<FeedStreamKey, boolean>>({
    notes: false,
    reposts: false,
    likes: false,
    you: false,
  });
  let resolvingTargets = $state(false);
  let targetVersion = $state(0);
  let engagementVersion = $state(0);
  let openReplyIds = $state<Set<string>>(new Set());
  let highlightedId = $state<string | null>(null);
  let pinnedForeignEvent = $state<{ seq: number; event: NostrEvent } | null>(null);
  let autoFetchPaused = $state(false);
  let resolvedAuthors = $state<Record<string, PostAuthorMeta>>({});

  let sectionEl = $state<HTMLElement | null>(null);
  let tabsScrollEl = $state<HTMLDivElement | null>(null);

  let activeFetches: Partial<Record<FeedStreamKey, { cancel: () => void }>> = {};
  let targetFetch: { cancel: () => void } | null = null;
  let engagementFetches: Array<{ cancel: () => void }> = [];
  let inFlightStreams: Record<FeedStreamKey, boolean> = {
    notes: false,
    reposts: false,
    likes: false,
    you: false,
  };
  let profileGen = 0;
  let scrolledFocusSeq = 0;
  let emptyFilterStreak = 0;
  let requestedTargetIds = new Set<string>();
  let requestedAuthorPks = new Set<string>();
  let resolvedAuthorKeys = new Set<string>();
  let initialCoalesceTimers: Partial<Record<FeedStreamKey, ReturnType<typeof setTimeout>>> = {};
  let initialPendingBatches: Partial<Record<FeedStreamKey, NostrEvent[]>> = {};
  let fullPageStarts = new Set<string>();
  let lastAppliedZapSeq = 0;

  $effect(() => {
    return subscribeEngagementCache(() => {
      engagementVersion += 1;
    });
  });

  $effect(() => {
    if (engagementScopeKey === getActiveEngagementScopeKey()) return;
    resetEngagementCachesForScope(engagementScopeKey);
    for (const req of engagementFetches) req.cancel();
    engagementFetches = [];
    engagementVersion = untrack(() => engagementVersion) + 1;
  });

  function getScrollContainer(): HTMLElement | null {
    if (!sectionEl) return null;
    return (sectionEl.closest(".overflow-y-auto") as HTMLElement | null) ?? null;
  }

  function getFeedViewStorageScope(
    currentMode: "profile" | "cluster" | "topic",
    tab: ProfileFeedTab
  ): string | null {
    if (currentMode === "cluster") return `cluster:${tab}`;
    if (currentMode === "topic") return `topic:${tab}`;
    return null;
  }

  function handleSelectFeedView(nextView: FeedViewMode) {
    if (feedView === nextView) return;
    feedView = nextView;
    const scope = getFeedViewStorageScope(mode, activeTab);
    if (scope) saveStoredFeedViewMode(scope, nextView);
    emptyFilterStreak = 0;
    autoFetchPaused = false;
  }

  function handleSelectTab(nextTab: ProfileFeedTab) {
    if (activeTab === nextTab) return;
    activeTab = nextTab;
    const scope = getFeedViewStorageScope(mode, nextTab);
    feedView = scope ? readStoredFeedViewMode(scope) : "feed";
  }

  function isFeedViewportFrozen(stream: FeedStreamKey): boolean {
    const store = getOrCreateProfileBuckets(cacheScopeKey);
    if (store[stream].events.length === 0) return false;
    const scroller = getScrollContainer();
    if (!scroller) return store[stream].loaded;
    const sectionTop = sectionEl?.offsetTop ?? 0;
    return scroller.scrollTop > Math.max(20, sectionTop - 24) || store[stream].loaded;
  }

  // Sync bucket state when switching profiles, clusters, or topics
  $effect(() => {
    const scopeKey = cacheScopeKey;
    const pk = normalizedPubKey;
    const currentMode = mode;
    const multiAuthor = isMultiAuthorMode;
    profileGen++;
    for (const key of ["notes", "reposts", "likes", "you"] as const) {
      activeFetches[key]?.cancel();
      activeFetches[key] = undefined;
      inFlightStreams[key] = false;
      const coalesceTimer = initialCoalesceTimers[key];
      if (coalesceTimer) {
        clearTimeout(coalesceTimer);
        initialCoalesceTimers[key] = undefined;
      }
      initialPendingBatches[key] = undefined;
    }
    fullPageStarts = new Set();
    targetFetch?.cancel();
    targetFetch = null;
    for (const req of engagementFetches) req.cancel();
    engagementFetches = [];
    requestedTargetIds.clear();
    emptyFilterStreak = 0;
    autoFetchPaused = false;
    resolvingTargets = false;
    pinnedForeignEvent = null;
    openReplyIds = new Set();
    loadingStreams = { notes: false, reposts: false, likes: false, you: false };

    const cached = getOrCreateProfileBuckets(scopeKey);
    if (!multiAuthor && cached.youViewerPubKey !== youPubKey) {
      cached.you = createEmptyBucket();
      cached.youViewerPubKey = youPubKey;
    }
    const fp = !multiAuthor ? focusedPost : null;
    let initialTab: ProfileFeedTab = multiAuthor ? "for-you" : "posts";
    if (fp && fp.pubKey.toLowerCase() === pk && fp.event) {
      initialTab = fp.event.kind === 1111 || isReplyEvent(fp.event.tags) ? "replies" : "posts";
      if (fp.event.pubkey.toLowerCase() === pk) {
        cached.notes.events = mergeSortedEvents(cached.notes.events, [fp.event]);
      }
    }
    activeTab = initialTab;
    const viewScope = getFeedViewStorageScope(currentMode, initialTab);
    feedView = viewScope ? readStoredFeedViewMode(viewScope) : "feed";
    buckets = {
      notes: { ...cached.notes },
      reposts: { ...cached.reposts },
      likes: { ...cached.likes },
      you: { ...cached.you },
      youViewerPubKey: cached.youViewerPubKey,
    };

    return () => {
      profileGen++;
      for (const key of ["notes", "reposts", "likes", "you"] as const) {
        activeFetches[key]?.cancel();
        activeFetches[key] = undefined;
        inFlightStreams[key] = false;
        const coalesceTimer = initialCoalesceTimers[key];
        if (coalesceTimer) {
          clearTimeout(coalesceTimer);
          initialCoalesceTimers[key] = undefined;
        }
        initialPendingBatches[key] = undefined;
      }
      targetFetch?.cancel();
      targetFetch = null;
      for (const req of engagementFetches) req.cancel();
      engagementFetches = [];
    };
  });

  // Reset only the "You" bucket when viewer changes on same profile
  $effect(() => {
    if (isMultiAuthorMode) return;
    const pk = normalizedPubKey;
    const yp = youPubKey;
    const cached = getOrCreateProfileBuckets(cacheScopeKey);
    if (cached.youViewerPubKey === yp) return;
    activeFetches.you?.cancel();
    activeFetches.you = undefined;
    inFlightStreams.you = false;
    cached.you = createEmptyBucket();
    cached.youViewerPubKey = yp;
    const curLoading = untrack(() => loadingStreams);
    if (curLoading.you) {
      loadingStreams = { ...curLoading, you: false };
    }
    buckets = { ...untrack(() => buckets), you: { ...cached.you }, youViewerPubKey: yp };
    if (untrack(() => activeTab) === "you" && (!yp || yp === pk)) {
      activeTab = "posts";
    }
  });

  async function filterEventsForTopicMode(events: NostrEvent[]): Promise<NostrEvent[]> {
    if (events.length === 0 || !graphReady) return [];
    const pks = Array.from(new Set(events.map((ev) => ev.pubkey.toLowerCase())));
    const allowed = await graphClient.filterSocialGraphPubKeys(pks);
    return events.filter((ev) => allowed.has(ev.pubkey.toLowerCase()));
  }

  function loadStreamPage(stream: FeedStreamKey, initial: boolean) {
    if (!canQueryFeed) return;
    const scopeKey = cacheScopeKey;
    const pk = normalizedPubKey;
    const cluster = isClusterMode;
    const topic = isTopicMode;
    const multiAuthor = isMultiAuthorMode;
    const clusterAuthors = normalizedAuthors;
    const tagsForTopic = topicSearchTags;
    const store = getOrCreateProfileBuckets(scopeKey);
    const bucket = store[stream];
    if (inFlightStreams[stream]) return;
    if (!initial && !bucket.hasMore) return;

    const myGen = profileGen;
    inFlightStreams[stream] = true;
    loadingStreams = { ...loadingStreams, [stream]: true };

    const isMediaFocus = feedView === "media-grid";
    const beforeIds = new Set(bucket.events.map((e) => e.id.toLowerCase()));
    const beforeTabCount =
      tabToStream(activeTab) === stream
        ? countTabMatches(activeTab, bucket.events, feedView === "media-grid")
        : 0;

    const until = !initial && bucket.oldestTs !== null ? bucket.oldestTs - 1 : undefined;
    const limit =
      stream === "notes"
        ? isMediaFocus
          ? initial
            ? INITIAL_MEDIA_NOTES_PAGE_SIZE
            : NEXT_MEDIA_NOTES_PAGE_SIZE
          : multiAuthor
            ? initial
              ? INITIAL_CLUSTER_NOTES_PAGE_SIZE
              : NEXT_CLUSTER_NOTES_PAGE_SIZE
            : initial
              ? INITIAL_NOTES_PAGE_SIZE
              : NEXT_NOTES_PAGE_SIZE
        : initial
          ? INITIAL_INTERACTION_PAGE_SIZE
          : NEXT_INTERACTION_PAGE_SIZE;

    const applyIncomingBatch = (batch: NostrEvent[], forceImmediate: boolean) => {
      if (myGen !== profileGen || batch.length === 0) return;

      if (initial && store[stream].events.length === 0 && !forceImmediate) {
        const pending = initialPendingBatches[stream] ?? [];
        pending.push(...batch);
        initialPendingBatches[stream] = pending;
        if (pending.length >= 6) {
          const t = initialCoalesceTimers[stream];
          if (t) {
            clearTimeout(t);
            initialCoalesceTimers[stream] = undefined;
          }
          initialPendingBatches[stream] = undefined;
          applyIncomingBatch(pending, true);
          return;
        }
        if (!initialCoalesceTimers[stream]) {
          initialCoalesceTimers[stream] = setTimeout(() => {
            initialCoalesceTimers[stream] = undefined;
            const buffered = initialPendingBatches[stream];
            initialPendingBatches[stream] = undefined;
            if (buffered && buffered.length > 0) {
              applyIncomingBatch(buffered, true);
            }
          }, INITIAL_FEED_COALESCE_MS);
        }
        return;
      }

      const merged = mergeFeedEventsWithoutViewportShift({
        existing: store[stream].events,
        existingDeferred: store[stream].deferredNewer,
        incoming: batch,
        mode: initial ? "initial" : "older",
        viewportFrozen: initial ? isFeedViewportFrozen(stream) || store[stream].events.length > 0 : true,
      });
      if (!merged.changed) return;
      store[stream].events = merged.events;
      store[stream].deferredNewer = merged.deferredNewer;
      buckets = { ...buckets, [stream]: { ...store[stream] } };
    };

    // Stream incremental batches on initial paint for fast time-to-first-post; for older
    // infinite-scroll pages, commit once all fast relays settle so slower relays' mid-page
    // timestamps sort cleanly into the bottom append instead of spilling into `deferredNewer`.
    const streamOnUpdate = initial
      ? (batch: NostrEvent[]) => {
          if (topic) {
            void filterEventsForTopicMode(batch).then((filtered) => {
              if (filtered.length > 0) applyIncomingBatch(filtered, false);
            });
          } else {
            applyIncomingBatch(batch, false);
          }
        }
      : undefined;
    const req =
      topic
        ? fetchTopicEventsPage(tagsForTopic, {
            kinds: streamKinds(stream),
            until,
            limit,
            timeoutMs: 3_500,
            onUpdate: streamOnUpdate,
          })
        : cluster
          ? fetchAuthorsPostsPage(clusterAuthors, {
              kinds: streamKinds(stream),
              until,
              limit,
              timeoutMs: 3_500,
              onUpdate: streamOnUpdate,
            })
          : stream === "you"
            ? youPubKey && youPubKey !== pk
              ? fetchProfileInteractionsPage(pk, youPubKey, {
                  until,
                  limit,
                  timeoutMs: 3_500,
                  onUpdate: streamOnUpdate,
                })
              : { promise: Promise.resolve<NostrEvent[]>([]), cancel: () => {} }
            : fetchUserPostsPage(pk, {
                kinds: streamKinds(stream),
                until,
                limit,
                timeoutMs: 3_500,
                onUpdate: streamOnUpdate,
              });
    activeFetches[stream] = req;

    void req.promise.then(async (rawPageEvents) => {
      if (myGen !== profileGen) return;
      const t = initialCoalesceTimers[stream];
      if (t) {
        clearTimeout(t);
        initialCoalesceTimers[stream] = undefined;
      }
      const buffered = initialPendingBatches[stream] ?? [];
      initialPendingBatches[stream] = undefined;

      // Advance oldestTs across raw relay results before social-graph filtering so pagination
      // never stalls on a page composed exclusively of out-of-graph events.
      let oldest = store[stream].oldestTs;
      for (const ev of rawPageEvents) {
        if (oldest === null || ev.created_at < oldest) {
          oldest = ev.created_at;
        }
      }

      const pageEvents = topic ? await filterEventsForTopicMode(rawPageEvents) : rawPageEvents;
      if (myGen !== profileGen) return;
      const combined = buffered.length > 0 ? [...buffered, ...pageEvents] : pageEvents;

      let newCount = 0;
      for (const ev of combined) {
        const eid = ev.id.toLowerCase();
        if (!beforeIds.has(eid)) {
          beforeIds.add(eid);
          newCount++;
        }
        if (oldest === null || ev.created_at < oldest) {
          oldest = ev.created_at;
        }
      }
      const merged = mergeFeedEventsWithoutViewportShift({
        existing: store[stream].events,
        existingDeferred: store[stream].deferredNewer,
        incoming: combined,
        mode: initial ? "initial" : "older",
        viewportFrozen: initial ? isFeedViewportFrozen(stream) || store[stream].events.length > 0 : true,
      });
      store[stream].events = merged.events;
      store[stream].deferredNewer = merged.deferredNewer;
      store[stream].oldestTs = oldest;
      store[stream].loaded = true;
      store[stream].hasMore =
        topic
          ? rawPageEvents.length >= Math.min(3, limit) && oldest !== null
          : newCount > 0 && combined.length >= Math.min(3, limit);

      if (tabToStream(activeTab) === stream) {
        const requireMedia = feedView === "media-grid";
        const afterTabCount = countTabMatches(activeTab, store[stream].events, requireMedia);
        const maxEmptyStreak = requireMedia
          ? MAX_CONSECUTIVE_EMPTY_MEDIA_PAGES
          : MAX_CONSECUTIVE_EMPTY_FILTER_PAGES;
        if (!initial && afterTabCount <= beforeTabCount && store[stream].hasMore) {
          emptyFilterStreak += 1;
          if (emptyFilterStreak >= maxEmptyStreak) {
            autoFetchPaused = true;
          }
        } else {
          emptyFilterStreak = 0;
          autoFetchPaused = false;
        }
      }

      inFlightStreams[stream] = false;
      loadingStreams = { ...loadingStreams, [stream]: false };
      buckets = { ...buckets, [stream]: { ...store[stream] } };
    });
  }

  const activeStream = $derived(tabToStream(activeTab));
  const currentBucket = $derived(buckets[activeStream]);

  // Trigger initial lazy load for the currently selected tab's backing stream
  $effect(() => {
    const scopeKey = cacheScopeKey;
    const stream = activeStream;
    const _tab = activeTab;
    void _tab;
    if (!canQueryFeed) return;
    emptyFilterStreak = 0;
    autoFetchPaused = false;
    fullPageStarts = new Set();
    const store = getOrCreateProfileBuckets(scopeKey);
    if (!store[stream].loaded && !inFlightStreams[stream]) {
      untrack(() => loadStreamPage(stream, true));
    }
  });

  // Prepend optimistic local notes posted by this user, a cluster member, or matching this topic
  $effect(() => {
    const scopeKey = cacheScopeKey;
    const pk = normalizedPubKey;
    const clusterSet = clusterAuthorSet;
    const tSet = topicTagSet;
    return subscribeLocalPostedNotes((event) => {
      if (event.kind !== 1) return;
      const authorPk = event.pubkey.toLowerCase();
      if (tSet) {
        const matchesTopic =
          event.tags.some((t) => t[0] === "t" && t[1] && tSet.has(t[1].toLowerCase())) ||
          Array.from(tSet).some((tag) =>
            new RegExp(`(^|[^\\p{L}\\p{N}_])#${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`, "iu").test(
              event.content
            )
          );
        if (!matchesTopic) return;
      } else if (clusterSet ? !clusterSet.has(authorPk) : authorPk !== pk) {
        return;
      }
      const store = getOrCreateProfileBuckets(scopeKey);
      const scroller = getScrollContainer();
      const atTop = !scroller || scroller.scrollTop <= 24;
      if (atTop) {
        store.notes.events = mergeSortedEvents(store.notes.events, [event]);
      } else {
        const merged = mergeFeedEventsWithoutViewportShift({
          existing: store.notes.events,
          existingDeferred: store.notes.deferredNewer,
          incoming: [event],
          mode: "live",
          viewportFrozen: true,
        });
        store.notes.events = merged.events;
        store.notes.deferredNewer = merged.deferredNewer;
      }
      buckets = { ...buckets, notes: { ...store.notes } };
    });
  });

  // Inject and focus a specific live post clicked from the Live widget
  $effect(() => {
    if (isMultiAuthorMode) return;
    const fp = focusedPost;
    const pk = normalizedPubKey;
    if (!fp || fp.pubKey.toLowerCase() !== pk) {
      highlightedId = null;
      pinnedForeignEvent = null;
      return;
    }
    const targetId = (fp.event?.id ?? fp.eventId)?.toLowerCase() ?? null;
    highlightedId = targetId;

    const applyFocusedEvent = (ev: NostrEvent) => {
      activeTab = ev.kind === 1111 || isReplyEvent(ev.tags) ? "replies" : "posts";
      if (ev.pubkey.toLowerCase() === pk) {
        pinnedForeignEvent = null;
        const store = getOrCreateProfileBuckets(cacheScopeKey);
        store.notes.events = mergeSortedEvents(store.notes.events, [ev]);
        buckets = { ...buckets, notes: { ...store.notes } };
      } else {
        pinnedForeignEvent = { seq: fp.seq, event: ev };
      }
    };

    if (fp.event) {
      applyFocusedEvent(fp.event);
      return;
    }

    if (targetId) {
      const store = getOrCreateProfileBuckets(cacheScopeKey);
      const localMatch =
        store.notes.events.find((e) => e.id.toLowerCase() === targetId) ??
        targetEventCache.get(targetId);
      if (localMatch) {
        applyFocusedEvent(localMatch);
        return;
      }

      let cancelled = false;
      const req = fetchEventById(targetId, { timeoutMs: 3_500 });
      void req.promise.then((ev) => {
        if (cancelled || !ev) return;
        cacheTargetEvent(ev);
        applyFocusedEvent(ev);
      });
      return () => {
        cancelled = true;
        req.cancel();
      };
    }
  });

  // Resolve target events for Reposts, Likes, and You
  $effect(() => {
    const tab = activeTab;
    if (tab !== "reposts" && tab !== "likes" && tab !== "you") {
      resolvingTargets = false;
      return;
    }
    const sourceEvents =
      tab === "reposts"
        ? buckets.reposts.events
        : tab === "likes"
          ? buckets.likes.events
          : buckets.you.events;
    const missingIds: string[] = [];
    let embeddedAdded = false;

    for (const ev of sourceEvents) {
      if (ev.kind === 7) {
        if (ev.content.trim() === "-") continue;
      } else if (ev.kind === 6 || ev.kind === 16) {
        const embedded = extractEmbeddedRepostEvent(ev);
        if (embedded) {
          if (!targetEventCache.has(embedded.id)) {
            cacheTargetEvent(embedded);
            embeddedAdded = true;
          }
          continue;
        }
      } else if (tab === "you") {
        continue;
      }
      const refId = extractReferencedEventId(ev.tags);
      if (refId && !targetEventCache.has(refId) && !requestedTargetIds.has(refId)) {
        requestedTargetIds.add(refId);
        missingIds.push(refId);
      }
    }

    if (embeddedAdded) targetVersion = untrack(() => targetVersion) + 1;
    if (missingIds.length === 0) return;

    const myGen = profileGen;
    resolvingTargets = true;
    targetFetch?.cancel();
    const req = fetchEventsByIds(missingIds, {
      timeoutMs: 3_500,
      onUpdate: (foundMap) => {
        if (myGen !== profileGen) return;
        for (const ev of foundMap.values()) cacheTargetEvent(ev);
        targetVersion += 1;
      },
    });
    targetFetch = req;

    void req.promise.then((foundMap) => {
      if (myGen !== profileGen) return;
      for (const ev of foundMap.values()) cacheTargetEvent(ev);
      targetVersion += 1;
      resolvingTargets = false;
    });
  });

  const visibleItems = $derived.by<FeedDisplayItem[]>(() => {
    void targetVersion;
    const items: FeedDisplayItem[] = [];
    const seen = new Set<string>();

    if (pinnedForeignEvent && focusedPost && pinnedForeignEvent.seq === focusedPost.seq) {
      const ev = pinnedForeignEvent.event;
      const evTab: ProfileFeedTab =
        ev.kind === 1111 || isReplyEvent(ev.tags) ? "replies" : "posts";
      if (activeTab === evTab) {
        const id = ev.id.toLowerCase();
        seen.add(id);
        items.push({ key: `pin:${id}`, event: ev });
      }
    }

    if (activeTab === "for-you") {
      void engagementVersion;
      const linearVer = $forYouLinearVersion;
      const rawPosts: NostrEvent[] = [];
      for (const ev of buckets.notes.events) {
        if (ev.kind === 1111 || isReplyEvent(ev.tags)) continue;
        const id = ev.id.toLowerCase();
        if (seen.has(id)) continue;
        seen.add(id);
        rawPosts.push(ev);
      }
      const follows = viewerFollowedSet ?? EMPTY_FOLLOWS;
      const getEng = (noteId: string) =>
        resolveViewerEngagement(engagementCache.get(noteId), normalizedViewer);
      const personal = getForYouPersonalScores(
        youPubKey,
        rawPosts,
        getEng,
        follows,
        linearVer
      );
      const ranked = rankForYouPosts(rawPosts, {
        follows,
        getEngagement: getEng,
        getAuthorMeta: resolveFeedAuthor,
        personal,
      });
      for (let i = 0; i < ranked.length; i++) {
        const ev = ranked[i]!;
        items.push({ key: ev.id.toLowerCase(), event: ev });
      }
      return items;
    }

    if (activeTab === "posts" || activeTab === "latest") {
      for (const ev of buckets.notes.events) {
        if (ev.kind === 1111 || isReplyEvent(ev.tags)) continue;
        const id = ev.id.toLowerCase();
        if (seen.has(id)) continue;
        seen.add(id);
        items.push({ key: id, event: ev });
      }
      return items;
    }

    if (activeTab === "replies") {
      for (const ev of buckets.notes.events) {
        if (ev.kind !== 1111 && !isReplyEvent(ev.tags)) continue;
        const id = ev.id.toLowerCase();
        if (seen.has(id)) continue;
        seen.add(id);
        items.push({ key: id, event: ev });
      }
      return items;
    }

    if (activeTab === "reposts") {
      for (const repostEv of buckets.reposts.events) {
        const embedded = extractEmbeddedRepostEvent(repostEv);
        const refId = embedded?.id ?? extractReferencedEventId(repostEv.tags);
        if (!refId || seen.has(refId)) continue;
        const target = targetEventCache.get(refId) ?? embedded;
        if (!target) continue;
        seen.add(refId);
        items.push({
          key: `repost:${repostEv.id}:${refId}`,
          event: target,
          contextBadge: { kind: "repost", createdAt: repostEv.created_at },
        });
      }
      return items;
    }

    if (activeTab === "likes") {
      for (const likeEv of buckets.likes.events) {
        if (likeEv.content.trim() === "-") continue;
        const refId = extractReferencedEventId(likeEv.tags);
        if (!refId || seen.has(refId)) continue;
        const target = targetEventCache.get(refId);
        if (!target) continue;
        seen.add(refId);
        items.push({
          key: `like:${likeEv.id}:${refId}`,
          event: target,
          contextBadge: {
            kind: "like",
            reaction: extractReactionDisplay(likeEv.content, likeEv.tags),
            createdAt: likeEv.created_at,
          },
        });
      }
      return items;
    }

    const seenReactionKeys = new Set<string>();
    for (const ev of buckets.you.events) {
      const actorPk = ev.pubkey.toLowerCase();
      const isViewerActor = Boolean(youPubKey && actorPk === youPubKey);
      if (ev.kind === 6 || ev.kind === 16) {
        const embedded = extractEmbeddedRepostEvent(ev);
        const refId = embedded?.id ?? extractReferencedEventId(ev.tags);
        if (!refId) continue;
        const target = targetEventCache.get(refId) ?? embedded;
        if (!target) continue;
        const dedupKey = `repost:${actorPk}:${refId}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        items.push({
          key: `you-repost:${ev.id}:${refId}`,
          event: target,
          contextBadge: {
            kind: "repost",
            actorPubKey: actorPk,
            isViewerActor,
            createdAt: ev.created_at,
          },
        });
        continue;
      }
      if (ev.kind === 7) {
        if (ev.content.trim() === "-") continue;
        const refId = extractReferencedEventId(ev.tags);
        if (!refId) continue;
        const rKey = `${actorPk}:${refId}`;
        if (seenReactionKeys.has(rKey)) continue;
        const target = targetEventCache.get(refId);
        if (!target) continue;
        seenReactionKeys.add(rKey);
        items.push({
          key: `you-like:${ev.id}:${refId}`,
          event: target,
          contextBadge: {
            kind: "like",
            reaction: extractReactionDisplay(ev.content, ev.tags),
            actorPubKey: actorPk,
            isViewerActor,
            createdAt: ev.created_at,
          },
        });
        continue;
      }
      const id = ev.id.toLowerCase();
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({ key: `you:${id}`, event: ev });
    }
    return items;
  });

  const isMediaGridView = $derived(feedView === "media-grid");

  const mediaGridItems = $derived.by<FeedDisplayItem[]>(() => {
    if (!isMediaGridView) return [];
    const out: FeedDisplayItem[] = [];
    for (let i = 0; i < visibleItems.length; i++) {
      const item = visibleItems[i]!;
      if (eventHasMedia(item.event)) out.push(item);
    }
    return out;
  });

  // When switching into Media Grid on a text-only batch, or when page 1 of a noisy topic
  // hashtag only returned out-of-graph spam, automatically scan up to 2 older pages.
  $effect(() => {
    if (!active || !canQueryFeed) return;
    if (!isMediaGridView && !isTopicMode) return;
    const count = isMediaGridView ? mediaGridItems.length : visibleItems.length;
    if (
      count === 0 &&
      currentBucket.loaded &&
      currentBucket.hasMore &&
      !loadingStreams[activeStream] &&
      !autoFetchPaused &&
      emptyFilterStreak < 2
    ) {
      untrack(() => loadStreamPage(activeStream, false));
    }
  });

  // Batch-fetch social-graph-filtered engagement stats for visible posts (skipped in Media Grid!)
  $effect(() => {
    if (!graphReady || !active || isMediaGridView) return;
    const scope = engagementScopeKey;
    resetEngagementCachesForScope(scope);
    const unqueried: string[] = [];
    const noteAuthors = new Map<string, string>();
    for (const item of visibleItems) {
      const id = item.event.id.toLowerCase();
      if (!queriedEngagementIds.has(id)) {
        rememberBoundedId(queriedEngagementIds, id, MAX_QUERIED_ENGAGEMENTS);
        unqueried.push(id);
        noteAuthors.set(id, item.event.pubkey);
      }
    }
    if (unqueried.length === 0) return;

    const myGen = profileGen;
    const viewer = normalizedViewer;
    for (let i = 0; i < unqueried.length; i += ENGAGEMENT_BATCH_SIZE) {
      const chunk = unqueried.slice(i, i + ENGAGEMENT_BATCH_SIZE);
      const applyBatch = (rawEvents: NostrEvent[]) => {
        void summarizeSocialGraphEngagements(chunk, rawEvents, viewer, noteAuthors).then(
          (summaries) => {
            if (myGen !== profileGen || scope !== engagementScopeKey) return;
            for (const [noteId, summary] of summaries) {
              upsertCachedEngagement(noteId, summary);
            }
            engagementVersion += 1;
          },
          () => {}
        );
      };
      const req = fetchNoteEngagementEvents(chunk, {
        timeoutMs: 3_500,
        onUpdate: applyBatch,
      });
      engagementFetches.push(req);
      void req.promise.then((rawEvents) => {
        applyBatch(rawEvents);
        engagementFetches = engagementFetches.filter((r) => r !== req);
      });
    }
  });

  // Resolve social-graph distance & profile metadata for non-owner post & open-reply authors
  // (skipped in Media Grid; cluster members already resolve synchronously via authorHints).
  $effect(() => {
    if (!active || isMediaGridView) return;
    void engagementVersion;
    const pkOwner = isMultiAuthorMode ? "" : normalizedPubKey;
    const hints = authorHints;
    const missingAuthors: string[] = [];
    const syncHits: Record<string, PostAuthorMeta> = {};

    const collectAuthor = (rawPk: string) => {
      const pk = rawPk.toLowerCase();
      if (pk === pkOwner) return;
      if (hints?.has(pk)) return;
      if (resolvedAuthorKeys.has(pk) || requestedAuthorPks.has(pk)) return;
      const cached = graphClient.getCachedProfileSummary(pk);
      if (cached) {
        resolvedAuthorKeys.add(pk);
        syncHits[pk] = {
          name: cached.profile.name,
          nip05: cached.profile.nip05,
          picture: cached.profile.picture,
          distance: cached.distance,
          mutualCount: cached.followedByFriendsCount,
        };
      } else {
        requestedAuthorPks.add(pk);
        missingAuthors.push(pk);
      }
    };

    for (const item of visibleItems) {
      collectAuthor(item.event.pubkey);
      const noteId = item.event.id.toLowerCase();
      if (openReplyIds.has(noteId)) {
        const eng = engagementCache.get(noteId);
        if (eng) {
          for (const reply of eng.replyEvents) collectAuthor(reply.pubkey);
        }
      }
    }
    if (Object.keys(syncHits).length > 0) {
      resolvedAuthors = { ...untrack(() => resolvedAuthors), ...syncHits };
    }
    if (missingAuthors.length === 0) return;

    let cancelled = false;
    void Promise.all(
      missingAuthors.map(async (pk) => {
        try {
          const summary = await graphClient.getProfileSummary(pk);
          return [
            pk,
            {
              name: summary.profile.name,
              nip05: summary.profile.nip05,
              picture: summary.profile.picture,
              distance: summary.distance,
              mutualCount: summary.followedByFriendsCount,
            } satisfies PostAuthorMeta,
          ] as const;
        } catch {
          return null;
        }
      })
    ).then((entries) => {
      if (cancelled) return;
      const updates: Record<string, PostAuthorMeta> = {};
      for (const entry of entries) {
        if (!entry) continue;
        resolvedAuthorKeys.add(entry[0]);
        updates[entry[0]] = entry[1];
      }
      if (Object.keys(updates).length > 0) {
        resolvedAuthors = { ...resolvedAuthors, ...updates };
      }
    });
    return () => {
      cancelled = true;
    };
  });

  // Live kind-0 updates for resolved non-owner post authors
  $effect(() => {
    return graphClient.subscribeProfiles((profile) => {
      if (!resolvedAuthorKeys.has(profile.pubKey)) return;
      const cur = resolvedAuthors[profile.pubKey];
      if (!cur) return;
      resolvedAuthors = {
        ...resolvedAuthors,
        [profile.pubKey]: {
          ...cur,
          name: profile.name || cur.name,
          nip05: profile.nip05 ?? cur.nip05,
          picture: profile.picture ?? cur.picture,
        },
      };
    });
  });

  // Smoothly scroll focused post into view
  $effect(() => {
    const fp = focusedPost;
    const pk = normalizedPubKey;
    const _items = visibleItems;
    void _items;
    if (!fp || fp.pubKey.toLowerCase() !== pk) return;
    if (scrolledFocusSeq === fp.seq || !sectionEl) return;
    const targetId = (fp.event?.id ?? fp.eventId)?.toLowerCase();
    if (targetId) {
      const el = sectionEl.querySelector(`[data-post-id="${targetId}"]`);
      if (el instanceof HTMLElement) {
        scrolledFocusSeq = fp.seq;
        requestAnimationFrame(() => {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
        });
      }
    } else {
      scrolledFocusSeq = fp.seq;
      requestAnimationFrame(() => {
        sectionEl?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
  });

  // Fetch thread replies whenever a reply drawer is open & unqueried
  $effect(() => {
    if (!graphReady || openReplyIds.size === 0) return;
    const scope = engagementScopeKey;
    resetEngagementCachesForScope(scope);
    const myGen = profileGen;
    const viewer = normalizedViewer;
    for (const noteId of openReplyIds) {
      if (queriedThreadReplyIds.has(noteId)) continue;
      rememberBoundedId(queriedThreadReplyIds, noteId, MAX_QUERIED_ENGAGEMENTS);
      const applyReplies = (rawEvents: NostrEvent[]) => {
        return summarizeSocialGraphEngagements([noteId], rawEvents, viewer).then(
          (summaries) => {
            if (myGen !== profileGen || scope !== engagementScopeKey) return;
            const summary = summaries.get(noteId);
            if (summary) {
              upsertCachedEngagement(noteId, summary);
              engagementVersion += 1;
            }
          },
          () => {}
        );
      };
      const req = fetchNoteEngagementEvents([noteId], {
        kinds: [1, 1111],
        limit: 100,
        timeoutMs: 3_000,
        onUpdate: (rawEvents) => {
          void applyReplies(rawEvents);
        },
      });
      engagementFetches.push(req);
      void req.promise.then(async (rawEvents) => {
        await applyReplies(rawEvents);
        engagementFetches = engagementFetches.filter((r) => r !== req);
      });
    }
  });

  // Lazily sync local Bayesian Ridge model when viewing a `For You` feed (zero cost on cold guests).
  $effect(() => {
    if (!active || activeTab !== "for-you") return;
    void engagementVersion;
    const rawPosts = buckets.notes.events.filter(
      (ev) => ev.kind !== 1111 && !isReplyEvent(ev.tags)
    );
    if (rawPosts.length === 0) return;
    const follows = viewerFollowedSet ?? EMPTY_FOLLOWS;
    const getEng = (noteId: string) =>
      resolveViewerEngagement(engagementCache.get(noteId), normalizedViewer);
    syncForYouLinear({
      viewerPubkey: youPubKey,
      active: true,
      events: rawPosts,
      getEngagement: getEng,
      follows,
    });
  });

  // Optimistic paid zap update
  $effect(() => {
    if (!lastPaidZap || lastPaidZap.seq === lastAppliedZapSeq) return;
    lastAppliedZapSeq = lastPaidZap.seq;
    const noteId = lastPaidZap.noteId.toLowerCase();
    const prev = engagementCache.get(noteId) ?? EMPTY_NOTE_ENGAGEMENT;
    upsertCachedEngagement(noteId, {
      ...EMPTY_NOTE_ENGAGEMENT,
      zapCount: prev.zapCount + 1,
      zapSats: prev.zapSats + lastPaidZap.amountSats,
      viewerZapped: true,
    });
    engagementVersion = untrack(() => engagementVersion) + 1;
    const paidEv = untrack(() => buckets.notes.events).find((ev) => ev.id.toLowerCase() === noteId);
    if (paidEv) recordForYouEngagement(youPubKey, paidEv, "zap");
  });

  function handleToggleReplies(targetEvent: NostrEvent) {
    const noteId = targetEvent.id.toLowerCase();
    const next = new Set(openReplyIds);
    if (next.has(noteId)) next.delete(noteId);
    else next.add(noteId);
    openReplyIds = next;
  }

  function handleLikeAction(targetEvent: NostrEvent, content = "+", emojiTag?: string[]) {
    if (!canWrite || !onLikePost || !normalizedViewer) {
      onRequireSignIn?.();
      return;
    }
    const normalizedContent = content.trim() || "+";
    const noteId = targetEvent.id.toLowerCase();
    const current = resolveViewerEngagement(engagementCache.get(noteId), normalizedViewer);
    const currentContent = current.viewerReacted ? (current.viewerReactionContent ?? "+") : null;
    if (currentContent === normalizedContent) return;

    const display = extractReactionDisplay(normalizedContent, emojiTag ? [emojiTag] : undefined);
    upsertCachedEngagement(noteId, {
      ...EMPTY_NOTE_ENGAGEMENT,
      reactionCount: 1,
      viewerReacted: true,
      viewerReactionContent: normalizedContent === "+" ? undefined : normalizedContent,
      viewerReactionShortcode: display.kind === "custom-emoji" ? display.shortcode : undefined,
      viewerReactionEmojiUrl: display.kind === "custom-emoji" ? display.url : undefined,
      reactionAuthors: [normalizedViewer],
    });
    engagementVersion += 1;
    recordForYouEngagement(youPubKey, targetEvent, "like");
    void onLikePost(targetEvent, normalizedContent, emojiTag).catch(() => {});
  }

  function handleRepostAction(targetEvent: NostrEvent) {
    if (!canWrite || !onRepostPost || !normalizedViewer) {
      onRequireSignIn?.();
      return;
    }
    const noteId = targetEvent.id.toLowerCase();
    const current = resolveViewerEngagement(engagementCache.get(noteId), normalizedViewer);
    if (current.viewerReposted) return;
    upsertCachedEngagement(noteId, {
      ...EMPTY_NOTE_ENGAGEMENT,
      repostCount: 1,
      viewerReposted: true,
      repostAuthors: [normalizedViewer],
    });
    engagementVersion += 1;
    recordForYouEngagement(youPubKey, targetEvent, "repost");
    void onRepostPost(targetEvent).catch(() => {});
  }

  function handleZapAction(targetEvent: NostrEvent, itemAuthor?: PostAuthorMeta) {
    onOpenZap?.({
      recipientPubKey: targetEvent.pubkey.toLowerCase(),
      recipientName: itemAuthor?.name,
      recipientNip05: itemAuthor?.nip05,
      recipientPicture: itemAuthor?.picture,
      recipientDistance: itemAuthor?.distance,
      recipientMutualCount: itemAuthor?.mutualCount,
      targetEvent,
    });
  }

  async function handleSubmitReply(targetEvent: NostrEvent, content: string) {
    if (!canWrite || !onReplyPost) {
      onRequireSignIn?.();
      return;
    }
    const signed = await onReplyPost(targetEvent, content).catch(() => null);
    if (!signed) return;
    const noteId = targetEvent.id.toLowerCase();
    upsertCachedEngagement(noteId, {
      ...EMPTY_NOTE_ENGAGEMENT,
      replyCount: 1,
      replyEvents: [signed],
    });
    engagementVersion += 1;
    recordForYouEngagement(youPubKey, targetEvent, "reply");
  }

  function resolveFeedAuthor(pk: string): PostAuthorMeta | undefined {
    if (!isMultiAuthorMode && pk === normalizedPubKey) return author;
    return resolvedAuthors[pk] ?? authorHints?.get(pk);
  }

  function resolveReplyAuthor(pk: string): PostAuthorMeta | undefined {
    return resolveFeedAuthor(pk);
  }

  const deferredNewCount = $derived(
    countTabMatches(activeTab, currentBucket.deferredNewer, isMediaGridView)
  );

  function handleFlushDeferredNewer() {
    const store = getOrCreateProfileBuckets(cacheScopeKey);
    const bucket = store[activeStream];
    if (bucket.deferredNewer.length === 0) return;
    bucket.events = mergeSortedEvents(bucket.events, bucket.deferredNewer);
    bucket.deferredNewer = [];
    buckets = { ...buckets, [activeStream]: { ...bucket } };
    const scroller = getScrollContainer();
    if (scroller && sectionEl) {
      const targetTop = Math.max(0, sectionEl.offsetTop - 8);
      if (scroller.scrollTop > targetTop) {
        scroller.scrollTo({ top: targetTop, behavior: "smooth" });
      }
    }
  }

  const displayedCount = $derived(isMediaGridView ? mediaGridItems.length : visibleItems.length);

  const feedPages = $derived.by(() => {
    if (isMediaGridView) return [];
    const grouped = groupStableFeedPages(visibleItems, FEED_PAGE_CHUNK_SIZE, fullPageStarts);
    fullPageStarts = grouped.nextFullPageStarts;
    return grouped.pages;
  });

  const isStreamLoading = $derived(loadingStreams[activeStream]);
  const initialLoading = $derived(
    !canQueryFeed ||
      (!currentBucket.loaded && isStreamLoading && displayedCount === 0) ||
      (isMediaGridView && isStreamLoading && displayedCount === 0) ||
      ((activeTab === "reposts" || activeTab === "likes" || activeTab === "you") &&
        resolvingTargets &&
        displayedCount === 0)
  );

  const emptyMessage = $derived(
    isMediaGridView
      ? "No recent media posts found."
      : activeTab === "replies"
        ? "No recent replies found."
        : activeTab === "reposts"
          ? "No recent reposts found."
          : activeTab === "likes"
            ? "No recent likes found."
            : activeTab === "you"
              ? "No interactions with you found."
              : "No recent posts found."
  );

  function getItemEngagement(noteId: string) {
    void engagementVersion;
    return resolveViewerEngagement(engagementCache.get(noteId), normalizedViewer);
  }
</script>

<section
  bind:this={sectionEl}
  data-testid={isTopicMode
    ? "topic-posts-section"
    : isClusterMode
      ? "cluster-posts-section"
      : "profile-posts-section"}
  aria-label={isTopicMode ? "Topic feeds" : isClusterMode ? "Cluster feeds" : "Profile feeds"}
  class="flex flex-col gap-2 pt-2.5 border-t border-slate-800/75"
>
  <div class="flex items-center gap-1.5 min-w-0">
    <div class="hscroll-wrap relative flex-1 min-w-0">
      <div
        bind:this={tabsScrollEl}
        use:horizontalWheelScroll={true}
        role="tablist"
        aria-label={isTopicMode ? "Topic feeds" : isClusterMode ? "Cluster feeds" : "Profile feeds"}
        data-testid={isTopicMode
          ? "topic-feed-tabs"
          : isClusterMode
            ? "cluster-feed-tabs"
            : "profile-feed-tabs"}
        class="flex items-center gap-1 overflow-x-auto overscroll-x-contain no-scrollbar py-0.5 select-none"
      >
        {#each visibleTabs as tab (tab.id)}
          {@const tabActive = activeTab === tab.id}
          <button
            type="button"
            role="tab"
            aria-selected={tabActive}
            data-testid={isTopicMode
              ? `topic-tab-${tab.id}`
              : isClusterMode
                ? `cluster-tab-${tab.id}`
                : `profile-tab-${tab.id}`}
            onclick={() => handleSelectTab(tab.id)}
            class={`shrink-0 px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors cursor-pointer whitespace-nowrap ${
              tabActive
                ? "bg-violet-500/25 border-violet-400/55 text-white"
                : "bg-slate-800/45 border-slate-700/50 text-slate-400 hover:text-slate-200 hover:bg-slate-800/75"
            }`}
          >
            {tab.label}
          </button>
        {/each}
      </div>
      <HorizontalScrollArrows target={tabsScrollEl} compact={true} />
    </div>

    <div
      role="group"
      aria-label="Feed view"
      data-testid="feed-view-switcher"
      class="shrink-0 inline-flex items-center gap-0.5 p-0.5 rounded-full bg-slate-800/55 border border-slate-700/55 select-none"
    >
      <button
        type="button"
        data-testid="feed-view-feed"
        aria-label="Feed view"
        aria-pressed={!isMediaGridView}
        title="Feed view"
        onclick={() => handleSelectFeedView("feed")}
        class={`grid h-6 w-6 place-items-center rounded-full transition-colors cursor-pointer ${
          !isMediaGridView
            ? "bg-violet-500/35 text-violet-100"
            : "text-slate-400 hover:text-slate-100 hover:bg-slate-700/60"
        }`}
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5" aria-hidden="true">
          <path d="M3 4.5A1.5 1.5 0 0 1 4.5 3h11A1.5 1.5 0 0 1 17 4.5v2A1.5 1.5 0 0 1 15.5 8h-11A1.5 1.5 0 0 1 3 6.5v-2ZM3 11.5A1.5 1.5 0 0 1 4.5 10h11a1.5 1.5 0 0 1 1.5 1.5v4a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 15.5v-4Z" />
        </svg>
      </button>
      <button
        type="button"
        data-testid="feed-view-media-grid"
        aria-label="Media grid"
        aria-pressed={isMediaGridView}
        title="Media grid"
        onclick={() => handleSelectFeedView("media-grid")}
        class={`grid h-6 w-6 place-items-center rounded-full transition-colors cursor-pointer ${
          isMediaGridView
            ? "bg-violet-500/35 text-violet-100"
            : "text-slate-400 hover:text-slate-100 hover:bg-slate-700/60"
        }`}
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5" aria-hidden="true">
          <path d="M2.5 3.75A1.25 1.25 0 0 1 3.75 2.5h3a1.25 1.25 0 0 1 1.25 1.25v3A1.25 1.25 0 0 1 6.75 8h-3A1.25 1.25 0 0 1 2.5 6.75v-3ZM10.5 3.75a1.25 1.25 0 0 1 1.25-1.25h4.5a1.25 1.25 0 0 1 1.25 1.25v3A1.25 1.25 0 0 1 16.25 8h-4.5a1.25 1.25 0 0 1-1.25-1.25v-3ZM2.5 11.75a1.25 1.25 0 0 1 1.25-1.25h3A1.25 1.25 0 0 1 8 11.75v4.5a1.25 1.25 0 0 1-1.25 1.25h-3a1.25 1.25 0 0 1-1.25-1.25v-4.5ZM10.5 11.75a1.25 1.25 0 0 1 1.25-1.25h4.5a1.25 1.25 0 0 1 1.25 1.25v4.5a1.25 1.25 0 0 1-1.25 1.25h-4.5a1.25 1.25 0 0 1-1.25-1.25v-4.5Z" />
        </svg>
      </button>
    </div>
  </div>

  {#if initialLoading}
    {#if isMediaGridView}
      <div
        data-testid="media-grid-loading"
        class="delayed-loading grid grid-cols-3 gap-[2px] rounded-xl overflow-hidden"
        role="status"
      >
        {#each MEDIA_GRID_SKELETON_TILES as tile (tile)}
          <div class="aspect-square bg-slate-800/60 animate-pulse"></div>
        {/each}
      </div>
    {:else}
      <div data-testid="profile-posts-loading" class="delayed-loading flex flex-col gap-2 min-h-[160px]" role="status">
        <div class="rounded-xl glass-card p-3 flex flex-col gap-2">
          <div class="h-2.5 w-24 rounded bg-slate-700/50 animate-pulse"></div>
          <div class="h-3 w-full rounded bg-slate-700/40 animate-pulse"></div>
          <div class="h-3 w-3/4 rounded bg-slate-700/40 animate-pulse"></div>
        </div>
        <div class="rounded-xl glass-card p-3 flex flex-col gap-2">
          <div class="h-2.5 w-20 rounded bg-slate-700/50 animate-pulse"></div>
          <div class="h-3 w-5/6 rounded bg-slate-700/40 animate-pulse"></div>
        </div>
      </div>
    {/if}
  {:else if displayedCount === 0}
    <div class="flex items-center justify-between gap-2 text-xs text-slate-500 py-1 select-none">
      <span>{emptyMessage}</span>
      {#if currentBucket.hasMore}
        <button
          type="button"
          onclick={() => {
            emptyFilterStreak = 0;
            autoFetchPaused = false;
            loadStreamPage(activeStream, false);
          }}
          class="text-[11px] font-medium text-violet-300 hover:text-violet-200 cursor-pointer shrink-0"
        >
          {isStreamLoading ? "Loading…" : "Search older"}
        </button>
      {/if}
    </div>
  {:else}
    <div class="flex flex-col gap-2">
      {#if deferredNewCount > 0}
        <button
          type="button"
          data-testid="feed-new-posts-pill"
          onclick={handleFlushDeferredNewer}
          class="self-center px-3 py-1 rounded-full bg-violet-500/25 hover:bg-violet-500/35 border border-violet-400/50 text-[11px] font-semibold text-violet-100 transition-colors cursor-pointer"
        >
          ↑ Show {deferredNewCount} newer {deferredNewCount === 1 ? "post" : "posts"}
        </button>
      {/if}

      {#if isMediaGridView}
        <FeedMediaGrid
          items={mediaGridItems}
          {active}
          resetKey={`${cacheScopeKey}:${activeTab}`}
          {onOpenMedia}
          {onOpenThread}
        />
      {:else}
        {#each feedPages as pageItems, pageIndex (pageItems[0]?.key ?? `page-${pageIndex}`)}
          {@const sig = pageItems.map((it) => it.key).join("|")}
          {@const complete =
            pageIndex < feedPages.length - 1 || pageItems.length === FEED_PAGE_CHUNK_SIZE}
          <FeedPageChunk {complete} itemKeysSignature={sig}>
            {#each pageItems as item (item.key)}
              {@const pk = item.event.pubkey.toLowerCase()}
              {@const noteId = item.event.id.toLowerCase()}
              {@const itemAuthor = resolveFeedAuthor(pk)}
              {@const repliesOpen = openReplyIds.has(noteId)}
              <UserPostItem
                event={item.event}
                author={itemAuthor}
                contextBadge={item.contextBadge}
                engagement={getItemEngagement(noteId)}
                {repliesOpen}
                {canWrite}
                {active}
                viewerPubKey={normalizedViewer}
                following={viewerFollowedSet?.has(pk) ?? false}
                muted={viewerMutedSet?.has(pk) ?? false}
                {onToggleFollow}
                {onToggleMute}
                resolveReplyAuthor={repliesOpen ? resolveReplyAuthor : undefined}
                onToggleReplies={handleToggleReplies}
                onLike={handleLikeAction}
                onRepost={handleRepostAction}
                onZap={handleZapAction}
                onSubmitReply={handleSubmitReply}
                {onOpenMedia}
                {onOpenThread}
                {onRequireSignIn}
                highlighted={highlightedId !== null && noteId === highlightedId}
              />
            {/each}
          </FeedPageChunk>
        {/each}
      {/if}

      {#if currentBucket.hasMore}
        <div
          use:infiniteScrollSentinel={{
            enabled:
              active &&
              canQueryFeed &&
              currentBucket.hasMore &&
              currentBucket.loaded &&
              !initialLoading &&
              !isStreamLoading &&
              !autoFetchPaused,
            axis: "vertical",
            prefetchPx: isMediaGridView ? 520 : 240,
            recheckKey: `${active ? 1 : 0}:${cacheScopeKey}:${activeTab}:${feedView}:${displayedCount}:${currentBucket.events.length}:${isStreamLoading ? 1 : 0}`,
            onLoadMore: () => loadStreamPage(activeStream, false),
          }}
          class="py-1.5 text-center text-[11px] text-slate-500"
        >
          {#if isStreamLoading}
            <span class="delayed-loading">Loading older…</span>
          {:else if autoFetchPaused}
            <button
              type="button"
              onclick={() => {
                emptyFilterStreak = 0;
                autoFetchPaused = false;
                loadStreamPage(activeStream, false);
              }}
              class="text-violet-300 hover:text-violet-200 font-medium cursor-pointer"
            >
              Load older
            </button>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
</section>
