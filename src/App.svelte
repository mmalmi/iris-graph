<script lang="ts">
  import * as nip19 from "nostr-tools/nip19";
  import type { NostrEvent } from "nostr-pubsub";
  import { untrack } from "svelte";
  import type { MobileSheetState } from "./cards/NetworkGraph.svelte";
  import BridgeCard, { type BridgeCardSummary } from "./cards/BridgeCard.svelte";
  import ClusterCard, {
    type ClusterCardSummary,
    type ProfileClusterBadge,
  } from "./cards/ClusterCard.svelte";
  import ProfileCard from "./cards/ProfileCard.svelte";
  import SideMenuPanel, { MENU_PAGE_TITLES, type MenuPage } from "./cards/SideMenuPanel.svelte";
  import ThreadCard from "./cards/ThreadCard.svelte";
  import TopicCard, { type TopicViewAuthor, type TopicViewSummary } from "./cards/TopicCard.svelte";
  import Avatar from "./ui/Avatar.svelte";
  import SearchBox from "./ui/SearchBox.svelte";
  import type { SignInModalMode } from "./ui/SignInModal.svelte";
  import UserName from "./ui/UserName.svelte";
  import {
    applyFollowDeltasToContactsDraft,
    applyMuteDeltasToMuteListDraft,
    authStore,
    canWriteAccount,
    resolvePostSignInViewAs,
    signAccountEvent,
    type GraphAccount,
  } from "./utils/auth";
  import {
    decodeAppCardRoute,
    encodeProfileRoutePath,
    encodeThreadRoutePath,
    getKnownEvent,
    primeKnownEvent,
    syncCardRouteStack,
    type CardRoute,
  } from "./utils/cardRouteStack";
  import { resolveDisplayName } from "./utils/coolName";
  import { areProfileSummariesEqual } from "./utils/profileStability";
  import {
    emitLocalListAction,
    emitLocalPostedNote,
    fetchLatestContactsEvent,
    fetchLatestMuteListEvent,
    fetchUserLiveFromRelays,
    publishSignedEvent,
  } from "./utils/liveNostr";
  import {
    computeMobileSheetMetrics,
    computeMobileSheetVisual,
    resolveMobileSheetDetent,
  } from "./utils/mobileSheet";
  import type { FocusedPostRequest } from "./utils/noteEngagementCache";
  import {
    buildReactionEventDraft,
    buildReplyEventDraft,
    buildRepostEventDraft,
  } from "./utils/noteParser";
  import {
    getRouteState,
    navigate,
    navigateToBridge,
    navigateToCluster,
    router,
  } from "./utils/router";
  import { settingsStore } from "./utils/settings";
  import {
    appSettings,
    authState,
    createLocalStorageStore,
    graphStatus,
  } from "./utils/stores";
  import {
    DEFAULT_SOCIAL_GRAPH_ROOT,
    LOCALSTORAGE_PUBLICKEY,
    graphClient,
  } from "./worker/graphClient";
  import type { ProfileSummary } from "./worker/protocol";

  const HEX_64 = /^[0-9a-f]{64}$/i;
  type PanelMode = "none" | "card" | "menu";

  function extractFollowedSetFromEvent(event: NostrEvent | null): Set<string> {
    const out = new Set<string>();
    if (!event || !Array.isArray(event.tags)) return out;
    for (const tag of event.tags) {
      if (tag[0] === "p" && typeof tag[1] === "string" && HEX_64.test(tag[1])) {
        out.add(tag[1].toLowerCase());
      }
    }
    return out;
  }

  // Code-split heavy WebGL graph renderer + layout worker away from initial shell bundle.
  const networkGraphPromise = import("./cards/NetworkGraph.svelte").then((m) => m.default);

  const viewAsStore = createLocalStorageStore<string>(
    LOCALSTORAGE_PUBLICKEY,
    DEFAULT_SOCIAL_GRAPH_ROOT
  );
  const manualViewAsStore = createLocalStorageStore<boolean>("iris.graph.manualViewAs", false);

  const initialRoute = getRouteState();
  const initialCardRoute = decodeAppCardRoute(initialRoute);

  const signedInAccount = $derived($authState.activeAccount);
  const signedInPubKey = $derived(signedInAccount?.pubkey ?? null);
  const canWrite = $derived(canWriteAccount(signedInAccount, $authState.extensionPending));
  const status = $derived($graphStatus);
  const statusReady = $derived($graphStatus.ready);
  const statusRoot = $derived($graphStatus.root);
  const statusVersion = $derived($graphStatus.version);
  const statusLayoutVersion = $derived($graphStatus.layoutVersion);
  const statusProfileCount = $derived($graphStatus.profileCount);
  const statusDirectFollows = $derived($graphStatus.stats.sizeByDistance[1] ?? 0);
  const showOvermuted = $derived($appSettings.showOvermuted);
  const routerKey = $derived($router.key);
  const routerNavType = $derived($router.navigationType);

  let rootProfile = $state<ProfileSummary | null>(null);
  let signInModalOpen = $state(false);
  let signInModalMode = $state<SignInModalMode | undefined>(undefined);
  let signInModalComponent = $state<typeof import("./ui/SignInModal.svelte").default | null>(null);
  let viewerFollowedSet = $state<Set<string>>(new Set());
  let viewerMutedSet = $state<Set<string>>(new Set());
  let followError = $state<string | null>(null);

  let viewerContactsEvent: NostrEvent | null = null;
  let viewerFollowedSetVal = new Set<string>();
  const pendingFollowOps = new Map<string, boolean>();
  let localFollowBase: string[] = [];
  let contactsFetchPromise: Promise<NostrEvent | null> | null = null;
  let lastLocalContactTs = 0;
  let followPublishInFlight = false;

  let viewerMuteListEvent: NostrEvent | null = null;
  let viewerMutedSetVal = new Set<string>();
  const pendingMuteOps = new Map<string, boolean>();
  let localMuteBase: string[] = [];
  let muteListFetchPromise: Promise<NostrEvent | null> | null = null;
  let lastLocalMuteTs = 0;
  let mutePublishInFlight = false;
  const manualViewAs = $derived($manualViewAsStore === true);

  const normalizedViewAs = $derived(
    typeof $viewAsStore === "string" && HEX_64.test($viewAsStore)
      ? $viewAsStore.toLowerCase()
      : DEFAULT_SOCIAL_GRAPH_ROOT
  );

  const signedInHasFollows = $derived(viewerFollowedSet.size > 0);
  const homeRoot = $derived(
    signedInPubKey && signedInHasFollows ? signedInPubKey : DEFAULT_SOCIAL_GRAPH_ROOT
  );
  const isHomeRoot = $derived(normalizedViewAs === homeRoot);

  const paramSelectedUser = $derived($router.paramSelectedUser);
  const paramTopicTag = $derived($router.paramTopicTag);
  const paramClusterId = $derived($router.paramClusterId);
  const paramBridge = $derived($router.paramBridge);
  const activeCardRoute = $derived(
    decodeAppCardRoute({ paramSelectedUser, paramTopicTag, paramClusterId, paramBridge })
  );
  const selectedUser = $derived(
    activeCardRoute?.kind === "profile" ? activeCardRoute.pubKey : null
  );
  const activeTopicRouteTag = $derived(
    activeCardRoute?.kind === "topic" ? activeCardRoute.tag : null
  );
  const activeClusterRouteId = $derived(
    activeCardRoute?.kind === "cluster" ? activeCardRoute.clusterId : null
  );
  const activeBridgeRoute = $derived(
    activeCardRoute?.kind === "bridge"
      ? { a: activeCardRoute.clusterA, b: activeCardRoute.clusterB }
      : null
  );

  let threadAuthorsById = $state<Record<string, string>>({});
  const activeGraphSelectedPubKey = $derived.by(() => {
    if (selectedUser) return selectedUser;
    if (activeCardRoute?.kind === "thread") {
      return (
        threadAuthorsById[activeCardRoute.key] ??
        (activeCardRoute.eventId ? threadAuthorsById[activeCardRoute.eventId] : undefined) ??
        activeCardRoute.authorHint ??
        (activeCardRoute.eventId
          ? getKnownEvent(activeCardRoute.eventId)?.pubkey?.toLowerCase()
          : undefined) ??
        null
      );
    }
    return null;
  });

  let cardStack = $state<CardRoute[]>(initialCardRoute ? [initialCardRoute] : []);
  // Keep resident cardStack items in stable DOM mount order so revisiting an existing card
  // via Back/Forward only toggles visibility without moving DOM subtrees or resetting scroll.
  const cardMountOrder = new Map<string, number>();
  let nextCardMountSeq = 1;
  const renderedCardStack = $derived.by(() => {
    const stack = activeCardRoute ? syncCardRouteStack(cardStack, activeCardRoute) : cardStack;
    for (const entry of stack) {
      if (!cardMountOrder.has(entry.key)) {
        cardMountOrder.set(entry.key, nextCardMountSeq++);
      }
    }
    return [...stack].sort(
      (a, b) => (cardMountOrder.get(a.key) ?? 0) - (cardMountOrder.get(b.key) ?? 0)
    );
  });
  let panelMode = $state<PanelMode>(initialCardRoute ? "card" : "none");
  let canGoBackInCard = $state(false);
  let topicSummariesByTag = $state<Record<string, TopicViewSummary>>({});
  let clusterSummariesById = $state<Record<number, ClusterCardSummary>>({});
  let bridgeSummariesByKey = $state<Record<string, BridgeCardSummary>>({});
  let lookupUserCluster = $state<(pubKey: string) => ProfileClusterBadge | null>(() => null);

  const historyTrail: { locationKey: string; routeKey: string | null }[] = [
    { locationKey: initialRoute.key, routeKey: initialCardRoute?.key ?? null },
  ];
  let historyCursor = 0;

  const scrollContainers = new Map<string, HTMLDivElement | null>();
  const scrollContainerCallbacks = new Map<string, (node: HTMLDivElement | null) => void>();
  const scrollByLocationKey = new Map<string, number>();
  const scrollByRouteKey = new Map<string, number>();
  let scrollElTick = $state(0);
  let lastRestoredScrollNavKey = "";

  let liveCardExpanded = $state<boolean>(
    typeof window !== "undefined" && window.innerWidth < 768
      ? false
      : (settingsStore.getState().liveFeedOpen ?? true)
  );
  let centerRequest = $state<{ pubKey: string; seq: number } | null>(null);
  let centerSeq = 0;
  let focusClusterRequest = $state<{ clusterId: number; seq: number } | null>(null);
  let focusClusterSeq = 0;
  let focusBridgeRequest = $state<{ a: number; b: number; seq: number } | null>(null);
  let focusBridgeSeq = 0;
  let focusedPost = $state<FocusedPostRequest | null>(null);
  let focusPostSeq = 0;
  let menuPage = $state<MenuPage>("root");
  let viewportSize = $state<{ isMobile: boolean; height: number }>({
    isMobile: typeof window !== "undefined" ? window.innerWidth < 768 : false,
    height: typeof window !== "undefined" ? window.innerHeight : 800,
  });
  let sheetExpanded = $state(false);
  let sheetDragHeight = $state<number | null>(null);
  let sheetDragging = $state(false);
  let sheetClosing = $state(false);
  let sheetEntered = $state(false);

  let appRootEl = $state<HTMLDivElement | null>(null);
  let hoverCardHostComponent = $state<
    typeof import("./ui/ProfileHoverCardHost.svelte").default | null
  >(null);
  let sheetEl = $state<HTMLElement | null>(null);
  let sheetBodyEl: HTMLDivElement | null = null;
  let suppressHandleClick = false;
  let sheetCloseTimer: ReturnType<typeof setTimeout> | null = null;

  function rememberScrollTop(locKey: string, routeKey: string, top: number) {
    const safeTop = Math.max(0, Math.round(top));
    if (scrollByLocationKey.size >= 40 && !scrollByLocationKey.has(locKey)) {
      const oldest = scrollByLocationKey.keys().next().value;
      if (oldest !== undefined) scrollByLocationKey.delete(oldest);
    }
    scrollByLocationKey.set(locKey, safeTop);

    if (scrollByRouteKey.size >= 40 && !scrollByRouteKey.has(routeKey)) {
      const oldest = scrollByRouteKey.keys().next().value;
      if (oldest !== undefined) scrollByRouteKey.delete(oldest);
    }
    scrollByRouteKey.set(routeKey, safeTop);
  }

  function captureActiveCardScroll() {
    const routeKey = untrack(() => activeCardRoute?.key ?? null);
    if (!routeKey) return;
    const el = scrollContainers.get(routeKey);
    if (el) {
      rememberScrollTop(getRouteState().key, routeKey, el.scrollTop);
    }
  }

  function getCardScrollRef(entryKey: string): (node: HTMLDivElement | null) => void {
    let cb = scrollContainerCallbacks.get(entryKey);
    if (!cb) {
      cb = (node: HTMLDivElement | null) => {
        if (node) {
          scrollContainers.set(entryKey, node);
          if (untrack(() => activeCardRoute?.key) === entryKey) {
            sheetBodyEl = node;
            scrollElTick = untrack(() => scrollElTick) + 1;
          }
        } else {
          scrollContainers.delete(entryKey);
        }
      };
      scrollContainerCallbacks.set(entryKey, cb);
    }
    return cb;
  }

  function cancelPendingSheetClose() {
    if (sheetCloseTimer !== null) {
      clearTimeout(sheetCloseTimer);
      sheetCloseTimer = null;
    }
    sheetClosing = false;
  }

  // Lazy-load the delegated desktop hovercard host only on hover-capable viewports.
  $effect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(hover: hover) and (pointer: fine)");
    let cancelled = false;
    const maybeLoad = () => {
      if (!media.matches || hoverCardHostComponent) return;
      void import("./ui/ProfileHoverCardHost.svelte")
        .then((m) => {
          if (!cancelled) hoverCardHostComponent = m.default;
        })
        .catch(() => {});
    };
    maybeLoad();
    media.addEventListener("change", maybeLoad);
    return () => {
      cancelled = true;
      media.removeEventListener("change", maybeLoad);
    };
  });

  // Track viewport size for mobile bottom-sheet metrics.
  $effect(() => {
    if (typeof window === "undefined") return;
    const syncViewport = () => {
      const nextHeight = window.visualViewport?.height ?? window.innerHeight;
      viewportSize = {
        isMobile: window.innerWidth < 768,
        height: Math.round(nextHeight),
      };
    };
    window.addEventListener("resize", syncViewport);
    window.visualViewport?.addEventListener("resize", syncViewport);
    return () => {
      window.removeEventListener("resize", syncViewport);
      window.visualViewport?.removeEventListener("resize", syncViewport);
    };
  });

  // Cleanup close timer on unmount.
  $effect(() => {
    return () => {
      if (sheetCloseTimer !== null) {
        clearTimeout(sheetCloseTimer);
      }
    };
  });

  const sheetMetrics = $derived(computeMobileSheetMetrics(viewportSize.height));

  // Open shared profile/thread card automatically whenever a profile or thread route is active.
  $effect(() => {
    const route = activeCardRoute;
    if (route) {
      cancelPendingSheetClose();
      sheetDragHeight = null;
      sheetDragging = false;
      cardStack = syncCardRouteStack(untrack(() => cardStack), route);
      if (untrack(() => panelMode) !== "card") {
        sheetExpanded = false;
      }
      panelMode = "card";
    } else {
      if (untrack(() => panelMode) === "card") {
        panelMode = "none";
      }
      if (typeof document !== "undefined") {
        document.title = "Nostr Social Graph";
      }
    }
  });

  // Track in-app navigation trail so the card Back button always appears whenever back-navigable history exists.
  $effect(() => {
    const locKey = routerKey;
    const navType = routerNavType;
    const routeKey = activeCardRoute?.key ?? null;
    let cursor = historyCursor;
    const currentEntry = historyTrail[cursor];

    if (currentEntry && currentEntry.locationKey === locKey) {
      currentEntry.routeKey = routeKey;
    } else if (navType === "PUSH") {
      historyTrail.splice(cursor + 1);
      historyTrail.push({ locationKey: locKey, routeKey });
      cursor = historyTrail.length - 1;
    } else if (navType === "REPLACE") {
      historyTrail[cursor] = { locationKey: locKey, routeKey };
    } else if (navType === "POP") {
      const foundIdx = historyTrail.findIndex((item) => item.locationKey === locKey);
      if (foundIdx >= 0) {
        cursor = foundIdx;
        historyTrail[cursor]!.routeKey = routeKey;
      } else {
        historyTrail.splice(0, historyTrail.length, { locationKey: locKey, routeKey });
        cursor = 0;
      }
    }

    historyCursor = cursor;
    canGoBackInCard = cursor > 0;
  });

  // Continuously persist active card's scroll offset & restore exact scrollTop on POP (Back/Forward).
  $effect(() => {
    void scrollElTick;
    const mode = panelMode;
    const routeKey = activeCardRoute?.key;
    const locKey = routerKey;
    const navType = routerNavType;
    if (mode !== "card" || !routeKey) return;
    const el = scrollContainers.get(routeKey);
    if (!el) return;
    sheetBodyEl = el;

    let userScrolled = false;
    let restoring = false;
    let rafId = 0;
    let rafId2 = 0;

    const navSig = `${locKey}:${routeKey}:${navType}`;
    const shouldRestoreOrReset = lastRestoredScrollNavKey !== navSig;
    lastRestoredScrollNavKey = navSig;

    if (shouldRestoreOrReset && navType === "POP") {
      const saved =
        scrollByLocationKey.get(locKey) ?? scrollByRouteKey.get(routeKey) ?? 0;
      restoring = saved > 0;
      el.scrollTop = saved;
      rafId = requestAnimationFrame(() => {
        if (!userScrolled && Math.abs(el.scrollTop - saved) > 1) {
          el.scrollTop = saved;
        }
        rafId2 = requestAnimationFrame(() => {
          if (!userScrolled && Math.abs(el.scrollTop - saved) > 1) {
            el.scrollTop = saved;
          }
          restoring = false;
        });
      });
    } else if (shouldRestoreOrReset && navType === "PUSH") {
      el.scrollTop = 0;
      rememberScrollTop(locKey, routeKey, 0);
    }

    const markUserInput = () => {
      userScrolled = true;
      restoring = false;
    };
    const onScroll = () => {
      if (restoring) return;
      rememberScrollTop(locKey, routeKey, el.scrollTop);
    };
    el.addEventListener("wheel", markUserInput, { passive: true });
    el.addEventListener("touchstart", markUserInput, { passive: true });
    el.addEventListener("pointerdown", markUserInput, { passive: true });
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (rafId2) cancelAnimationFrame(rafId2);
      el.removeEventListener("wheel", markUserInput);
      el.removeEventListener("touchstart", markUserInput);
      el.removeEventListener("pointerdown", markUserInput);
      el.removeEventListener("scroll", onScroll);
    };
  });

  // Boot graph worker once on mount.
  $effect(() => {
    void graphClient.ensureInitialized(untrack(() => normalizedViewAs));
  });

  const migratedReadOnlyViewAs = authStore.consumeMigratedViewAsPubkey();
  let appliedMigratedViewAs = false;

  // Preserve previous legacy read-only npub perspective as "Viewing as" when it has follows.
  $effect(() => {
    if (!migratedReadOnlyViewAs || appliedMigratedViewAs || !statusReady) return;
    appliedMigratedViewAs = true;
    if (signedInPubKey || manualViewAs) return;
    void graphClient
      .getFollowingPubKeys(migratedReadOnlyViewAs)
      .then((follows) => {
        if (follows.length > 0 && !untrack(() => signedInPubKey || manualViewAs)) {
          viewAsStore.set(migratedReadOnlyViewAs);
        }
      })
      .catch(() => {});
  });

  // Sync graph root whenever normalizedViewAs changes.
  $effect(() => {
    if (!statusReady) return;
    if (statusRoot !== normalizedViewAs) {
      void graphClient.setRoot(normalizedViewAs);
    }
  });

  $effect(() => {
    if (!statusReady) return;
    void graphClient.setIncludeOvermuted(showOvermuted);
  });

  // Auto-recover on initial page load if stale localStorage points to an unknown/0-follow pubkey.
  $effect(() => {
    if (!statusReady || manualViewAs) return;
    if (statusRoot !== normalizedViewAs) return;
    if (normalizedViewAs === DEFAULT_SOCIAL_GRAPH_ROOT) return;
    if (statusDirectFollows === 0) {
      viewAsStore.set(DEFAULT_SOCIAL_GRAPH_ROOT);
      if (!activeCardRoute) navigate("/", { replace: true });
    }
  });

  // Load top-right root profile summary (without churning object references on unrelated live updates).
  $effect(() => {
    const _v = statusVersion;
    void _v;
    if (!statusReady) return;
    const rootPk = normalizedViewAs;
    let cancelled = false;
    const cached = graphClient.getCachedProfileSummary(rootPk);
    if (cached && !areProfileSummariesEqual(untrack(() => rootProfile), cached)) {
      rootProfile = cached;
    }
    graphClient
      .getProfileSummary(rootPk)
      .then((res) => {
        if (!cancelled && !areProfileSummariesEqual(untrack(() => rootProfile), res)) {
          rootProfile = res;
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  });

  // Keep top-right root pill in sync immediately when live kind 0 profile updates arrive.
  $effect(() => {
    const rootPk = normalizedViewAs;
    return graphClient.subscribeProfiles((profile) => {
      if (profile.pubKey !== rootPk) return;
      if (!rootProfile) return;
      rootProfile = {
        ...rootProfile,
        profile: {
          ...rootProfile.profile,
          name: profile.name || rootProfile.profile.name,
          nip05: profile.nip05 ?? rootProfile.profile.nip05,
          picture: profile.picture ?? rootProfile.profile.picture,
          about: profile.about ?? rootProfile.profile.about,
          website: profile.website ?? rootProfile.profile.website,
        },
      };
    });
  });

  // Clear follow error whenever switching inspected user or account.
  $effect(() => {
    void selectedUser;
    void signedInPubKey;
    followError = null;
  });

  // Hydrate signed-in user's contacts (from local graph + background relays) and apply viewAs rule.
  $effect(() => {
    const pk = signedInPubKey;
    const isReady = statusReady;

    viewerContactsEvent = null;
    pendingFollowOps.clear();
    localFollowBase = [];
    contactsFetchPromise = null;
    lastLocalContactTs = 0;

    viewerMuteListEvent = null;
    pendingMuteOps.clear();
    localMuteBase = [];
    muteListFetchPromise = null;
    lastLocalMuteTs = 0;

    if (!pk) {
      viewerFollowedSetVal = new Set();
      viewerFollowedSet = new Set();
      viewerMutedSetVal = new Set();
      viewerMutedSet = new Set();
      return;
    }

    let cancelled = false;

    const applyPendingToSet = (base: Iterable<string>): Set<string> => {
      const merged = new Set<string>(base);
      for (const [targetPk, shouldFollow] of pendingFollowOps) {
        if (shouldFollow) merged.add(targetPk);
        else merged.delete(targetPk);
      }
      return merged;
    };

    const applyPendingMutesToSet = (base: Iterable<string>): Set<string> => {
      const merged = new Set<string>(base);
      for (const [targetPk, shouldMute] of pendingMuteOps) {
        if (shouldMute) merged.add(targetPk);
        else merged.delete(targetPk);
      }
      return merged;
    };

    const hydrateLocal = async () => {
      if (!isReady) return;
      try {
        const [localFollows, localMutes] = await Promise.all([
          graphClient.getFollowingPubKeys(pk),
          graphClient.getMutedPubKeys(pk),
        ]);
        if (cancelled) return;
        localFollowBase = localFollows;
        localMuteBase = localMutes;
        const nextSet = applyPendingToSet(localFollows);
        viewerFollowedSetVal = nextSet;
        viewerFollowedSet = nextSet;
        const nextMuted = applyPendingMutesToSet(localMutes);
        viewerMutedSetVal = nextMuted;
        viewerMutedSet = nextMuted;
        const curViewAs = untrack(() => normalizedViewAs);
        const nextView = resolvePostSignInViewAs({
          signedInPubkey: pk,
          signedInFollowCount: nextSet.size,
          currentViewAs: curViewAs,
          defaultRoot: DEFAULT_SOCIAL_GRAPH_ROOT,
          manualViewAs,
        });
        if (nextView !== curViewAs) {
          viewAsStore.set(nextView);
        }
      } catch {
        // Ignore transient worker errors
      }
    };
    void hydrateLocal();

    const stopLiveUser = fetchUserLiveFromRelays(
      pk,
      {
        onProfile: (liveProfile) => {
          void graphClient.upsertProfile(liveProfile);
        },
        onListEvent: (event) => {
          if (event.kind === 3 && event.created_at <= lastLocalContactTs) return;
          if (event.kind === 10000 && event.created_at <= lastLocalMuteTs) return;
          void graphClient.applyEvents([event]);
        },
      },
      { force: true }
    );

    const contactsPromise = fetchLatestContactsEvent(pk, { timeoutMs: 5_000 });
    contactsFetchPromise = contactsPromise;

    const mutePromise = fetchLatestMuteListEvent(pk, { timeoutMs: 5_000 });
    muteListFetchPromise = mutePromise;

    void mutePromise.then(async (ev) => {
      if (cancelled || !ev) return;
      if (viewerMuteListEvent && viewerMuteListEvent.created_at >= ev.created_at) {
        return;
      }
      viewerMuteListEvent = ev;
      const baseMuted = extractFollowedSetFromEvent(ev);
      const mergedMuted = applyPendingMutesToSet(baseMuted);
      viewerMutedSetVal = mergedMuted;
      viewerMutedSet = mergedMuted;

      if (isReady) {
        const effectiveDraft =
          pendingMuteOps.size > 0
            ? applyMuteDeltasToMuteListDraft(
                ev,
                pendingMuteOps,
                Math.max(Math.floor(Date.now() / 1000), lastLocalMuteTs + 1)
              )
            : { created_at: ev.created_at, tags: ev.tags };
        lastLocalMuteTs = Math.max(lastLocalMuteTs, effectiveDraft.created_at);
        await graphClient.applyEvents([
          {
            kind: 10000,
            pubkey: ev.pubkey.toLowerCase(),
            created_at: effectiveDraft.created_at,
            tags: effectiveDraft.tags,
          },
        ]);
      }
    });

    void contactsPromise.then(async (ev) => {
      if (cancelled || !ev) return;
      if (viewerContactsEvent && viewerContactsEvent.created_at >= ev.created_at) {
        return;
      }
      viewerContactsEvent = ev;
      const baseFollowed = extractFollowedSetFromEvent(ev);
      const mergedFollowed = applyPendingToSet(baseFollowed);
      viewerFollowedSetVal = mergedFollowed;
      viewerFollowedSet = mergedFollowed;

      if (isReady) {
        const effectiveDraft =
          pendingFollowOps.size > 0
            ? applyFollowDeltasToContactsDraft(
                ev,
                pendingFollowOps,
                Math.max(Math.floor(Date.now() / 1000), lastLocalContactTs + 1)
              )
            : { created_at: ev.created_at, tags: ev.tags };
        lastLocalContactTs = Math.max(lastLocalContactTs, effectiveDraft.created_at);
        await graphClient.applyEvents([
          {
            kind: 3,
            pubkey: ev.pubkey.toLowerCase(),
            created_at: effectiveDraft.created_at,
            tags: effectiveDraft.tags,
          },
        ]);
      }
      if (cancelled) return;
      const curViewAs = untrack(() => normalizedViewAs);
      const nextView = resolvePostSignInViewAs({
        signedInPubkey: pk,
        signedInFollowCount: mergedFollowed.size,
        currentViewAs: curViewAs,
        defaultRoot: DEFAULT_SOCIAL_GRAPH_ROOT,
        manualViewAs,
      });
      if (nextView !== curViewAs) {
        viewAsStore.set(nextView);
      }
    });

    return () => {
      cancelled = true;
      stopLiveUser();
    };
  });

  // Always refresh the active "View as" root's recent kind 0 & kind 3 follow list from Nostr relays.
  $effect(() => {
    if (!statusReady) return;
    if (!settingsStore.getState().relayGraphUpdates) return;
    return fetchUserLiveFromRelays(
      normalizedViewAs,
      {
        onProfile: (liveProfile) => {
          void graphClient.upsertProfile(liveProfile);
        },
        onListEvent: (event) => {
          void graphClient.applyEvents([event], true);
        },
      },
      { force: true }
    );
  });

  function onSelect(pubkey: string) {
    const normalized = pubkey.toLowerCase();
    captureActiveCardScroll();
    focusedPost = null;
    navigate(encodeProfileRoutePath(normalized));
    if (selectedUser === normalized) {
      if (panelMode !== "card") sheetExpanded = false;
      panelMode = "card";
    }
  }

  function handleOpenThread(event: NostrEvent) {
    captureActiveCardScroll();
    primeKnownEvent(event);
    const id = event.id.toLowerCase();
    const author = event.pubkey.toLowerCase();
    if (threadAuthorsById[id] !== author) {
      threadAuthorsById = { ...threadAuthorsById, [id]: author };
    }
    focusedPost = null;
    navigate(encodeThreadRoutePath(event));
    panelMode = "card";
  }

  function handleCardBack() {
    captureActiveCardScroll();
    if (canGoBackInCard) {
      navigate(-1);
      return;
    }
    if (activeCardRoute?.kind === "thread") {
      const fallbackAuthor =
        threadAuthorsById[activeCardRoute.key] ??
        (activeCardRoute.eventId ? threadAuthorsById[activeCardRoute.eventId] : undefined) ??
        activeCardRoute.authorHint;
      if (fallbackAuthor) {
        navigate(encodeProfileRoutePath(fallbackAuthor), { replace: true });
        return;
      }
    }
    navigate("/");
  }

  function handleSelectCluster(clusterId: number) {
    captureActiveCardScroll();
    focusedPost = null;
    if (activeClusterRouteId === clusterId) {
      if (panelMode !== "card") sheetExpanded = false;
      panelMode = "card";
      return;
    }
    navigateToCluster(clusterId);
  }

  function handleFocusCluster(clusterId: number) {
    focusClusterRequest = { clusterId, seq: ++focusClusterSeq };
  }

  function handleSelectBridge(clusterA: number, clusterB: number, focus = false) {
    captureActiveCardScroll();
    focusedPost = null;
    if (focus) {
      focusBridgeRequest = { a: clusterA, b: clusterB, seq: ++focusBridgeSeq };
    }
    if (
      activeBridgeRoute &&
      activeBridgeRoute.a === clusterA &&
      activeBridgeRoute.b === clusterB
    ) {
      if (panelMode !== "card") sheetExpanded = false;
      panelMode = "card";
      return;
    }
    navigateToBridge(clusterA, clusterB);
  }

  function handleOpenClusterFromProfile(clusterId: number) {
    handleFocusCluster(clusterId);
    handleSelectCluster(clusterId);
  }

  function handleSelectTopicAuthorPost(item: TopicViewAuthor) {
    if (item.eventId) {
      handleFocusLivePost({ pubKey: item.pubKey, eventId: item.eventId });
    } else {
      onSelect(item.pubKey);
    }
  }

  function handleTopicSummaryChange(summary: TopicViewSummary | null) {
    if (!summary) return;
    topicSummariesByTag = { ...untrack(() => topicSummariesByTag), [summary.tag]: summary };
  }

  function handleClusterSummaryChange(summary: ClusterCardSummary | null) {
    if (!summary) return;
    clusterSummariesById = { ...untrack(() => clusterSummariesById), [summary.id]: summary };
  }

  function handleBridgeSummaryChange(summary: BridgeCardSummary | null) {
    if (!summary) return;
    const key = `bridge:${summary.clusterA.id}:${summary.clusterB.id}`;
    bridgeSummariesByKey = { ...untrack(() => bridgeSummariesByKey), [key]: summary };
  }

  function handleThreadAuthorResolved(eventId: string, pubKey: string) {
    const id = eventId.toLowerCase();
    const pk = pubKey.toLowerCase();
    const prev = untrack(() => threadAuthorsById);
    if (prev[id] !== pk) {
      threadAuthorsById = { ...prev, [id]: pk };
    }
  }

  function handleFocusLivePost(focus: { pubKey: string; eventId?: string; event?: NostrEvent }) {
    captureActiveCardScroll();
    const normalized = focus.pubKey.toLowerCase();
    if (focus.event) {
      primeKnownEvent(focus.event);
    }
    if (focus.eventId) {
      const eid = focus.eventId.toLowerCase();
      if (threadAuthorsById[eid] !== normalized) {
        threadAuthorsById = { ...threadAuthorsById, [eid]: normalized };
      }
      focusedPost = null;
      navigate(
        encodeThreadRoutePath({
          id: eid,
          pubkey: normalized,
          kind: focus.event?.kind ?? 1,
        })
      );
      panelMode = "card";
      sheetExpanded = true;
      return;
    }
    focusedPost = {
      pubKey: normalized,
      eventId: focus.eventId,
      event: focus.event,
      seq: ++focusPostSeq,
    };
    navigate(encodeProfileRoutePath(normalized));
    panelMode = "card";
    sheetExpanded = true;
  }

  function onSelectFromSearch(pubkey: string) {
    onSelect(pubkey);
    centerRequest = { pubKey: pubkey.toLowerCase(), seq: ++centerSeq };
  }

  function handleCenterUser(pubkey: string) {
    centerRequest = { pubKey: pubkey.toLowerCase(), seq: ++centerSeq };
    sheetExpanded = false;
  }

  function handleViewAs(pubkey: string) {
    manualViewAsStore.set(true);
    viewAsStore.set(pubkey.toLowerCase());
  }

  function resetToDefault() {
    manualViewAsStore.set(false);
    viewAsStore.set(homeRoot);
    focusedPost = null;
    panelMode = "none";
    sheetExpanded = false;
    navigate("/");
  }

  function openSignInModal(mode?: SignInModalMode) {
    signInModalMode = mode;
    signInModalOpen = true;
    if (!signInModalComponent) {
      void import("./ui/SignInModal.svelte").then((mod) => {
        signInModalComponent = mod.default;
      });
    }
  }

  function handleSignedIn(_account: GraphAccount) {
    manualViewAsStore.set(false);
    followError = null;
  }

  function handleSignedOutCleanup(pubkey: string) {
    if (normalizedViewAs === pubkey.toLowerCase()) {
      manualViewAsStore.set(false);
      viewAsStore.set(DEFAULT_SOCIAL_GRAPH_ROOT);
    }
    followError = null;
  }

  async function handleSignOutPrompt(account: GraphAccount) {
    const isActive = account.pubkey === authStore.getSnapshot().activeAccount?.pubkey;
    const isShared = account.method === "shared";
    const basePrompt = isActive
      ? "Sign out of this profile on this device?"
      : isShared
        ? "Remove this profile from Iris Login in this browser?"
        : "Remove this profile from this device?";
    const msg = account.nsec
      ? `${basePrompt} Make sure you have backed up your secret key (nsec) first.`
      : isShared && !isActive
        ? `${basePrompt} Make sure you have backed up your secret key first.`
        : basePrompt;
    if (!window.confirm(msg)) return;
    if (isShared && !isActive) {
      await authStore.removeSharedAccount(account.pubkey);
      return;
    }
    authStore.signOut(account.pubkey);
    if (isActive) {
      handleSignedOutCleanup(account.pubkey);
    }
  }

  async function flushBackgroundFollowPublish(account: GraphAccount) {
    if (followPublishInFlight) return;
    followPublishInFlight = true;
    try {
      while (pendingFollowOps.size > 0) {
        if (authStore.getSnapshot().activeAccount?.pubkey !== account.pubkey) return;

        let baseEvent: { tags: readonly string[][]; content?: string; created_at?: number } | null =
          viewerContactsEvent;
        if (!baseEvent && localFollowBase.length > 0 && contactsFetchPromise) {
          const fetched = await contactsFetchPromise.catch(() => null);
          if (authStore.getSnapshot().activeAccount?.pubkey !== account.pubkey) return;
          if (fetched) {
            viewerContactsEvent = fetched;
            baseEvent = fetched;
          }
        }
        if (!baseEvent && localFollowBase.length > 0) {
          baseEvent = {
            tags: localFollowBase.map((pk) => ["p", pk]),
            content: "",
            created_at: Math.max(0, lastLocalContactTs - 1),
          };
        }

        const opsSnapshot = new Map(pendingFollowOps);
        if (opsSnapshot.size === 0) break;

        const draft = applyFollowDeltasToContactsDraft(
          baseEvent,
          opsSnapshot,
          Math.max(Math.floor(Date.now() / 1000), lastLocalContactTs)
        );
        const signed = await signAccountEvent(account, draft);
        if (authStore.getSnapshot().activeAccount?.pubkey !== account.pubkey) return;

        viewerContactsEvent = signed;
        lastLocalContactTs = Math.max(lastLocalContactTs, signed.created_at);

        for (const [pk, val] of opsSnapshot) {
          if (pendingFollowOps.get(pk) === val) {
            pendingFollowOps.delete(pk);
          }
        }

        void publishSignedEvent(signed).catch(() => {});
      }
    } catch (err) {
      if (authStore.getSnapshot().activeAccount?.pubkey === account.pubkey) {
        pendingFollowOps.clear();
        const fallbackSet = viewerContactsEvent
          ? extractFollowedSetFromEvent(viewerContactsEvent)
          : new Set(localFollowBase);
        viewerFollowedSetVal = fallbackSet;
        viewerFollowedSet = fallbackSet;
        const revertTs = Math.max(Math.floor(Date.now() / 1000), lastLocalContactTs + 1);
        lastLocalContactTs = revertTs;
        void graphClient.applyEvents(
          [
            {
              kind: 3,
              pubkey: account.pubkey,
              created_at: revertTs,
              tags: viewerContactsEvent
                ? viewerContactsEvent.tags
                : Array.from(fallbackSet, (pk) => ["p", pk]),
            },
          ],
          true
        );
        followError = err instanceof Error ? err.message : "Could not sign follow update.";
      }
    } finally {
      followPublishInFlight = false;
      if (
        pendingFollowOps.size > 0 &&
        authStore.getSnapshot().activeAccount?.pubkey === account.pubkey
      ) {
        void flushBackgroundFollowPublish(account);
      }
    }
  }

  function handleToggleFollow(targetPubKey: string, shouldFollow: boolean) {
    if (!signedInAccount || !canWrite) return;
    const target = targetPubKey.toLowerCase();
    if (target === signedInAccount.pubkey) return;

    followError = null;

    const nextSet = new Set(viewerFollowedSetVal);
    if (shouldFollow) nextSet.add(target);
    else nextSet.delete(target);
    viewerFollowedSetVal = nextSet;
    viewerFollowedSet = nextSet;
    pendingFollowOps.set(target, shouldFollow);

    const optimisticTs = Math.max(
      Math.floor(Date.now() / 1000),
      (viewerContactsEvent?.created_at ?? 0) + 1,
      lastLocalContactTs + 1
    );
    lastLocalContactTs = optimisticTs;

    const optimisticTags = viewerContactsEvent
      ? applyFollowDeltasToContactsDraft(viewerContactsEvent, pendingFollowOps, optimisticTs).tags
      : Array.from(nextSet, (pk) => ["p", pk]);

    void graphClient.applyEvents(
      [
        {
          kind: 3,
          pubkey: signedInAccount.pubkey,
          created_at: optimisticTs,
          tags: optimisticTags,
        },
      ],
      true
    );

    emitLocalListAction({
      kind: 3,
      srcPubKey: signedInAccount.pubkey,
      targetPubKey: target,
      action: shouldFollow ? "followed" : "unfollowed",
    });

    void flushBackgroundFollowPublish(signedInAccount);
  }

  async function flushBackgroundMutePublish(account: GraphAccount) {
    if (mutePublishInFlight) return;
    mutePublishInFlight = true;
    try {
      while (pendingMuteOps.size > 0) {
        if (authStore.getSnapshot().activeAccount?.pubkey !== account.pubkey) return;

        let baseEvent: { tags: readonly string[][]; content?: string; created_at?: number } | null =
          viewerMuteListEvent;
        if (!baseEvent && localMuteBase.length > 0 && muteListFetchPromise) {
          const fetched = await muteListFetchPromise.catch(() => null);
          if (authStore.getSnapshot().activeAccount?.pubkey !== account.pubkey) return;
          if (fetched) {
            viewerMuteListEvent = fetched;
            baseEvent = fetched;
          }
        }
        if (!baseEvent && localMuteBase.length > 0) {
          baseEvent = {
            tags: localMuteBase.map((pk) => ["p", pk]),
            content: "",
            created_at: Math.max(0, lastLocalMuteTs - 1),
          };
        }

        const opsSnapshot = new Map(pendingMuteOps);
        if (opsSnapshot.size === 0) break;

        const draft = applyMuteDeltasToMuteListDraft(
          baseEvent,
          opsSnapshot,
          Math.max(Math.floor(Date.now() / 1000), lastLocalMuteTs)
        );
        const signed = await signAccountEvent(account, draft);
        if (authStore.getSnapshot().activeAccount?.pubkey !== account.pubkey) return;

        viewerMuteListEvent = signed;
        lastLocalMuteTs = Math.max(lastLocalMuteTs, signed.created_at);

        for (const [pk, val] of opsSnapshot) {
          if (pendingMuteOps.get(pk) === val) {
            pendingMuteOps.delete(pk);
          }
        }

        void publishSignedEvent(signed).catch(() => {});
      }
    } catch {
      if (authStore.getSnapshot().activeAccount?.pubkey === account.pubkey) {
        pendingMuteOps.clear();
        const fallbackSet = viewerMuteListEvent
          ? extractFollowedSetFromEvent(viewerMuteListEvent)
          : new Set(localMuteBase);
        viewerMutedSetVal = fallbackSet;
        viewerMutedSet = fallbackSet;
        const revertTs = Math.max(Math.floor(Date.now() / 1000), lastLocalMuteTs + 1);
        lastLocalMuteTs = revertTs;
        void graphClient.applyEvents(
          [
            {
              kind: 10000,
              pubkey: account.pubkey,
              created_at: revertTs,
              tags: viewerMuteListEvent
                ? viewerMuteListEvent.tags
                : Array.from(fallbackSet, (pk) => ["p", pk]),
            },
          ],
          true
        );
      }
    } finally {
      mutePublishInFlight = false;
      if (
        pendingMuteOps.size > 0 &&
        authStore.getSnapshot().activeAccount?.pubkey === account.pubkey
      ) {
        void flushBackgroundMutePublish(account);
      }
    }
  }

  function handleToggleMute(targetPubKey: string, shouldMute: boolean) {
    if (!signedInAccount || !canWrite) return;
    const target = targetPubKey.toLowerCase();
    if (target === signedInAccount.pubkey) return;

    const nextSet = new Set(viewerMutedSetVal);
    if (shouldMute) nextSet.add(target);
    else nextSet.delete(target);
    viewerMutedSetVal = nextSet;
    viewerMutedSet = nextSet;
    pendingMuteOps.set(target, shouldMute);

    const optimisticTs = Math.max(
      Math.floor(Date.now() / 1000),
      (viewerMuteListEvent?.created_at ?? 0) + 1,
      lastLocalMuteTs + 1
    );
    lastLocalMuteTs = optimisticTs;

    const optimisticTags = viewerMuteListEvent
      ? applyMuteDeltasToMuteListDraft(viewerMuteListEvent, pendingMuteOps, optimisticTs).tags
      : Array.from(nextSet, (pk) => ["p", pk]);

    void graphClient.applyEvents(
      [
        {
          kind: 10000,
          pubkey: signedInAccount.pubkey,
          created_at: optimisticTs,
          tags: optimisticTags,
        },
      ],
      true
    );

    emitLocalListAction({
      kind: 10000,
      srcPubKey: signedInAccount.pubkey,
      targetPubKey: target,
      action: shouldMute ? "muted" : "unmuted",
    });

    void flushBackgroundMutePublish(signedInAccount);
  }

  async function handlePostLiveNote(
    content: string
  ): Promise<{ eventId: string; irisUrl: string; event: NostrEvent } | null> {
    if (!signedInAccount || !canWrite) return null;
    const trimmed = content.trim();
    if (!trimmed) return null;
    const draft = {
      kind: 1,
      created_at: Math.floor(Date.now() / 1000),
      tags: [] as string[][],
      content: trimmed,
    };
    const signed = await signAccountEvent(signedInAccount, draft);
    emitLocalPostedNote(signed);
    void publishSignedEvent(signed).catch(() => {});
    const noteBech32 = nip19.noteEncode(signed.id);
    return {
      eventId: signed.id,
      irisUrl: `https://social.iris.to/${noteBech32}`,
      event: signed,
    };
  }

  async function handleLikePost(
    target: NostrEvent,
    content = "+",
    emojiTag?: string[]
  ): Promise<NostrEvent | null> {
    if (!signedInAccount || !canWrite) return null;
    const draft = buildReactionEventDraft(target, content, undefined, emojiTag);
    const signed = await signAccountEvent(signedInAccount, draft);
    void publishSignedEvent(signed).catch(() => {});
    return signed;
  }

  async function handleRepostPost(target: NostrEvent): Promise<NostrEvent | null> {
    if (!signedInAccount || !canWrite) return null;
    const draft = buildRepostEventDraft(target);
    const signed = await signAccountEvent(signedInAccount, draft);
    void publishSignedEvent(signed).catch(() => {});
    return signed;
  }

  async function handleReplyPost(
    target: NostrEvent,
    content: string
  ): Promise<NostrEvent | null> {
    if (!signedInAccount || !canWrite) return null;
    const trimmed = content.trim();
    if (!trimmed) return null;
    const draft = buildReplyEventDraft(target, trimmed, signedInAccount.pubkey);
    const signed = await signAccountEvent(signedInAccount, draft);
    emitLocalPostedNote(signed);
    void publishSignedEvent(signed).catch(() => {});
    return signed;
  }

  function closePanel() {
    cancelPendingSheetClose();
    sheetDragHeight = null;
    sheetDragging = false;
    focusedPost = null;
    panelMode = "none";
    sheetExpanded = false;
    if (activeCardRoute) {
      navigate("/");
    }
  }

  function toggleMenu() {
    cancelPendingSheetClose();
    sheetDragHeight = null;
    sheetDragging = false;
    if (panelMode === "menu") {
      panelMode = "none";
    } else {
      sheetExpanded = false;
      menuPage = "root";
      panelMode = "menu";
    }
  }

  function navigateMenuPage(next: MenuPage) {
    menuPage = next;
    sheetBodyEl?.scrollTo({ top: 0 });
  }

  function toggleProfileCard(pubkey: string) {
    const normalized = pubkey.toLowerCase();
    if (panelMode === "card" && selectedUser === normalized) {
      closePanel();
    } else {
      onSelect(normalized);
    }
  }

  function finishSheetDrag(visibleHeight: number, velocityY: number, startDetent: "half" | "full") {
    const nextDetent = resolveMobileSheetDetent({
      visibleHeight,
      velocityY,
      startDetent,
      metrics: sheetMetrics,
    });
    sheetDragging = false;
    sheetDragHeight = null;
    if (nextDetent === "closed") {
      cancelPendingSheetClose();
      sheetClosing = true;
      sheetCloseTimer = setTimeout(() => {
        sheetCloseTimer = null;
        closePanel();
      }, 230);
    } else {
      cancelPendingSheetClose();
      sheetExpanded = nextDetent === "full";
    }
  }

  // Mobile bottom-sheet touch drag (continuous 1:1 tracking across half/full/close with momentum snap).
  $effect(() => {
    const el = sheetEl;
    const mode = panelMode;
    const expanded = sheetExpanded;
    const metrics = sheetMetrics;
    if (!el || mode === "none") return;

    let startX = 0;
    let startY = 0;
    let lastY = 0;
    let lastMoveTime = 0;
    let velSampleY = 0;
    let velSampleTime = 0;
    let velocityY = 0;
    let startDetent: "half" | "full" = expanded ? "full" : "half";
    let startHeight = startDetent === "full" ? metrics.fullHeight : metrics.halfHeight;
    let lastVisibleHeight = startHeight;
    let fromHandle = false;
    let inHorizontalScroller = false;
    let atTop = true;
    let lock: "none" | "sheet" | "scroll" | "horizontal" = "none";

    const isMobileViewport = () => window.innerWidth < 768;

    const onTouchStart = (e: TouchEvent) => {
      if (!isMobileViewport() || e.touches.length !== 1) return;
      const t = e.touches[0];
      const target = e.target as HTMLElement | null;
      fromHandle = Boolean(target?.closest("[data-sheet-handle]"));
      inHorizontalScroller = !fromHandle && Boolean(target?.closest(".overflow-x-auto"));
      const now = performance.now();
      startX = t.clientX;
      startY = t.clientY;
      lastY = t.clientY;
      lastMoveTime = now;
      velSampleY = t.clientY;
      velSampleTime = now;
      velocityY = 0;
      startDetent = expanded ? "full" : "half";
      startHeight = startDetent === "full" ? metrics.fullHeight : metrics.halfHeight;
      lastVisibleHeight = startHeight;
      atTop = (sheetBodyEl?.scrollTop ?? 0) <= 1;
      lock = "none";
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!isMobileViewport() || e.touches.length !== 1) return;
      if (lock === "scroll" || lock === "horizontal") return;
      const t = e.touches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      const now = performance.now();

      if (lock === "none") {
        if (inHorizontalScroller && Math.abs(dx) > 6 && Math.abs(dx) >= Math.abs(dy)) {
          lock = "horizontal";
          return;
        }
        if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.15) {
          lock = "horizontal";
          return;
        }
        if (fromHandle && Math.abs(dy) > 5) {
          lock = "sheet";
          sheetDragging = true;
        } else if (atTop && dy > 8 && Math.abs(dy) > Math.abs(dx)) {
          lock = "sheet";
          sheetDragging = true;
        } else if (!expanded && atTop && dy < -8 && Math.abs(dy) > Math.abs(dx)) {
          lock = "sheet";
          sheetDragging = true;
        } else if (Math.abs(dy) > 8) {
          lock = "scroll";
          return;
        } else {
          return;
        }
      }

      if (lock === "sheet") {
        e.preventDefault();
        suppressHandleClick = true;
        const dtSample = now - velSampleTime;
        if (dtSample >= 16) {
          velocityY = (t.clientY - velSampleY) / dtSample;
          if (dtSample >= 48) {
            velSampleY = lastY;
            velSampleTime = lastMoveTime;
          }
        }
        lastY = t.clientY;
        lastMoveTime = now;
        lastVisibleHeight = startHeight - dy;
        sheetDragHeight = lastVisibleHeight;
      }
    };

    const onTouchEnd = () => {
      if (lock === "sheet") {
        const pausedMs = performance.now() - lastMoveTime;
        const releaseVelocity = pausedMs > 90 ? 0 : velocityY;
        finishSheetDrag(lastVisibleHeight, releaseVelocity, startDetent);
        setTimeout(() => {
          suppressHandleClick = false;
        }, 120);
      }
      lock = "none";
    };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
    };
  });

  // Mouse/pen pointer drag on mobile-width viewports.
  function handleSheetPointerDown(e: PointerEvent) {
    if (e.pointerType === "touch" || e.button !== 0 || window.innerWidth >= 768) return;
    const target = e.target as HTMLElement | null;
    const fromHandle = Boolean(target?.closest("[data-sheet-handle]"));
    if (!fromHandle && target?.closest("button, a, input, select")) return;
    const inHorizontalScroller = !fromHandle && Boolean(target?.closest(".overflow-x-auto"));
    const atTop = (sheetBodyEl?.scrollTop ?? 0) <= 1;
    if (!fromHandle && !atTop) return;

    const startX = e.clientX;
    const startY = e.clientY;
    const startDetent: "half" | "full" = sheetExpanded ? "full" : "half";
    const startHeight = startDetent === "full" ? sheetMetrics.fullHeight : sheetMetrics.halfHeight;
    let dragging = false;
    let cancelled = false;
    let lastY = startY;
    let lastMoveTime = performance.now();
    let velSampleY = startY;
    let velSampleTime = lastMoveTime;
    let velocityY = 0;
    let lastVisibleHeight = startHeight;

    const onMove = (ev: PointerEvent) => {
      if (cancelled) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      const now = performance.now();
      if (!dragging) {
        if (inHorizontalScroller && Math.abs(dx) > 6 && Math.abs(dx) >= Math.abs(dy)) {
          cancelled = true;
          return;
        }
        if (
          fromHandle
            ? Math.abs(dy) > 5
            : (dy > 6 || (!sheetExpanded && dy < -6)) && Math.abs(dy) > Math.abs(dx)
        ) {
          dragging = true;
          suppressHandleClick = true;
          sheetDragging = true;
        } else {
          return;
        }
      }
      const dtSample = now - velSampleTime;
      if (dtSample >= 16) {
        velocityY = (ev.clientY - velSampleY) / dtSample;
        if (dtSample >= 48) {
          velSampleY = lastY;
          velSampleTime = lastMoveTime;
        }
      }
      lastY = ev.clientY;
      lastMoveTime = now;
      lastVisibleHeight = startHeight - dy;
      sheetDragHeight = lastVisibleHeight;
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      if (dragging) {
        const pausedMs = performance.now() - lastMoveTime;
        const releaseVelocity = pausedMs > 90 ? 0 : velocityY;
        finishSheetDrag(lastVisibleHeight, releaseVelocity, startDetent);
        setTimeout(() => {
          suppressHandleClick = false;
        }, 120);
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  const rootResolvedName = $derived(
    resolveDisplayName(rootProfile?.profile.name, normalizedViewAs, rootProfile?.profile.nip05)
  );

  const mobileSheetVisible = $derived(
    panelMode !== "none" && (panelMode !== "card" || activeCardRoute !== null)
  );

  $effect(() => {
    if (!mobileSheetVisible || !viewportSize.isMobile) {
      sheetEntered = false;
      return;
    }
    const raf = requestAnimationFrame(() => {
      sheetEntered = true;
    });
    return () => cancelAnimationFrame(raf);
  });

  const mobileSheetState = $derived<MobileSheetState>(
    !mobileSheetVisible || sheetClosing ? "closed" : sheetExpanded ? "expanded" : "compact"
  );
  const mobileSheetTargetVisibleHeight = $derived(
    sheetClosing || !sheetEntered
      ? 0
      : sheetDragHeight !== null
        ? sheetDragHeight
        : sheetExpanded
          ? sheetMetrics.fullHeight
          : sheetMetrics.halfHeight
  );
  const mobileSheetVisual = $derived(
    computeMobileSheetVisual(mobileSheetTargetVisibleHeight, sheetMetrics)
  );
  const mobileSheetStyleAttr = $derived(
    viewportSize.isMobile
      ? `height: ${mobileSheetVisual.heightPx}px; transform: translate3d(0, ${mobileSheetVisual.translateYPx}px, 0); transition: ${
          sheetDragging
            ? "none"
            : "height 280ms cubic-bezier(0.22, 1, 0.36, 1), transform 260ms cubic-bezier(0.22, 1, 0.36, 1)"
        };`
      : undefined
  );

  const viewingAsSignedIn = $derived(Boolean(signedInPubKey && normalizedViewAs === signedInPubKey));
</script>

<div bind:this={appRootEl} class="relative h-[100dvh] w-screen overflow-hidden bg-[#090b13] text-slate-100">
  <!-- Fullscreen interactive social graph canvas -->
  {#await networkGraphPromise}
    <div class="absolute inset-0 bg-[#090b13] flex items-center justify-center text-slate-400 text-sm">
      Loading graph renderer…
    </div>
  {:then NetworkGraph}
    <NetworkGraph
      rootPubKey={normalizedViewAs}
      selectedPubKey={activeGraphSelectedPubKey ?? ""}
      activeTopicTag={activeTopicRouteTag}
      activeClusterId={activeClusterRouteId}
      activeBridge={activeBridgeRoute}
      {centerRequest}
      {focusClusterRequest}
      {focusBridgeRequest}
      isDefaultRoot={isHomeRoot}
      layoutVersion={statusLayoutVersion}
      ready={statusReady}
      hasOpenPanel={panelMode !== "none"}
      {mobileSheetState}
      liveComposerUser={signedInAccount && canWrite
        ? { pubKey: signedInAccount.pubkey, name: signedInAccount.name }
        : null}
      onPostLiveNote={handlePostLiveNote}
      onFocusLivePost={handleFocusLivePost}
      onSelectUser={onSelect}
      onSelectCluster={handleSelectCluster}
      onSelectBridge={(a, b) => handleSelectBridge(a, b, false)}
      onTopicSummaryChange={handleTopicSummaryChange}
      onClusterSummaryChange={handleClusterSummaryChange}
      onBridgeSummaryChange={handleBridgeSummaryChange}
      onClusterLookupChange={(fn) => {
        lookupUserCluster = fn;
      }}
      onViewAsUser={handleViewAs}
      onResetToDefault={resetToDefault}
      onClickBackground={closePanel}
      onLiveCardExpandedChange={(expanded) => {
        liveCardExpanded = expanded;
      }}
    >
      {#snippet headerLeft()}
        <SearchBox
          onSelect={onSelectFromSearch}
          profileCount={statusProfileCount}
          graphVersion={statusVersion}
          menuOpen={panelMode === "menu"}
          onToggleMenu={toggleMenu}
        />
      {/snippet}

      {#snippet headerRight()}
        {#if !signedInAccount}
          <button
            type="button"
            data-testid="topbar-sign-in"
            onclick={() => openSignInModal("create-profile")}
            class="pointer-events-auto inline-flex items-center justify-center h-10 md:h-11 px-3.5 rounded-full text-xs font-semibold border glass-control-active hover:brightness-110 transition cursor-pointer whitespace-nowrap select-none"
          >
            Sign in
          </button>
        {:else if !viewingAsSignedIn}
          <button
            type="button"
            data-testid="topbar-account-btn"
            onpointerdown={() => graphClient.prefetchProfileCard(signedInAccount.pubkey)}
            onclick={() => toggleProfileCard(signedInAccount.pubkey)}
            class={`pointer-events-auto inline-flex items-center gap-2 h-10 md:h-11 px-1.5 md:pl-1.5 md:pr-3 rounded-full border transition-colors cursor-pointer text-left select-none ${
              panelMode === "card" && selectedUser === signedInAccount.pubkey
                ? "glass-control-active"
                : "glass-control glass-control-interactive"
            }`}
            title="Open your profile"
            aria-label="Open your profile"
          >
            <Avatar
              width={28}
              pubKey={signedInAccount.pubkey}
              name={signedInAccount.name}
              showBadge={false}
              showTooltip={false}
            />
            <span class="hidden lg:flex flex-col min-w-0 leading-none">
              <span
                class={`text-[9px] uppercase tracking-wider font-semibold leading-none mb-0.5 ${
                  canWrite ? "text-emerald-300/95" : "text-violet-300/90"
                }`}
              >
                {canWrite ? "Signed in" : "Read-only"}
              </span>
              <UserName
                pubKey={signedInAccount.pubkey}
                name={signedInAccount.name}
                className="text-xs max-w-[96px] truncate leading-tight"
                realClassName="font-semibold text-slate-100"
                placeholderClassName="italic font-normal text-violet-200/80"
              />
            </span>
          </button>
        {/if}

        {#if viewingAsSignedIn && signedInAccount}
          <button
            type="button"
            data-testid="topbar-account-btn"
            onpointerdown={() => graphClient.prefetchProfileCard(signedInAccount.pubkey)}
            onclick={() => toggleProfileCard(signedInAccount.pubkey)}
            aria-expanded={panelMode === "card" && selectedUser === signedInAccount.pubkey}
            class={`pointer-events-auto flex items-center gap-2 h-10 md:h-11 rounded-full border px-1.5 md:pl-1.5 md:pr-3 transition-colors cursor-pointer text-left select-none ${
              panelMode === "card" && selectedUser === signedInAccount.pubkey
                ? "glass-control-active"
                : "glass-control glass-control-interactive"
            }`}
            title={`Signed in as ${rootResolvedName.text} — open your profile`}
            aria-label={`Open profile for ${rootResolvedName.text}`}
          >
            <Avatar
              width={30}
              pubKey={normalizedViewAs}
              name={rootProfile?.profile.name}
              nip05={rootProfile?.profile.nip05}
              picture={rootProfile?.profile.picture}
              distance={0}
              showBadge={true}
              showTooltip={false}
              lookupIfMissing={rootProfile !== null}
            />
            <span class="hidden md:flex flex-col min-w-0 leading-none">
              <span
                class={`text-[9px] uppercase tracking-wider font-semibold leading-none mb-0.5 ${
                  canWrite ? "text-emerald-300/95" : "text-violet-300/90"
                }`}
              >
                {canWrite ? "Signed in" : "Read-only"}
              </span>
              <UserName
                pubKey={normalizedViewAs}
                name={rootProfile?.profile.name}
                nip05={rootProfile?.profile.nip05}
                className="text-xs max-w-[116px] truncate leading-tight"
                realClassName="font-semibold text-slate-100"
                placeholderClassName="italic font-normal text-slate-300"
                lookupIfMissing={rootProfile !== null}
              />
            </span>
          </button>
        {:else}
          <button
            type="button"
            data-testid="topbar-viewing-as-toggle"
            onpointerdown={() => graphClient.prefetchProfileCard(normalizedViewAs)}
            onclick={() => toggleProfileCard(normalizedViewAs)}
            aria-expanded={panelMode === "card" && selectedUser === normalizedViewAs}
            class={`pointer-events-auto flex items-center gap-2 h-10 md:h-11 rounded-full border px-1.5 md:pl-1.5 md:pr-3 transition-colors cursor-pointer text-left select-none ${
              panelMode === "card" && selectedUser === normalizedViewAs
                ? "glass-control-active"
                : "glass-control glass-control-interactive"
            }`}
            title={`Viewing as ${rootResolvedName.text} — open profile`}
            aria-label={`Viewing as ${rootResolvedName.text}`}
          >
            <Avatar
              width={30}
              pubKey={normalizedViewAs}
              name={rootProfile?.profile.name}
              nip05={rootProfile?.profile.nip05}
              picture={rootProfile?.profile.picture}
              distance={0}
              showBadge={true}
              showTooltip={false}
              lookupIfMissing={rootProfile !== null}
            />
            <span class="hidden md:flex flex-col min-w-0 leading-none">
              <span class="text-[9px] uppercase tracking-wider font-semibold leading-none mb-0.5 text-violet-300/90">
                Viewing as
              </span>
              <UserName
                pubKey={normalizedViewAs}
                name={rootProfile?.profile.name}
                nip05={rootProfile?.profile.nip05}
                className="text-xs max-w-[116px] truncate leading-tight"
                realClassName="font-semibold text-slate-100"
                placeholderClassName="italic font-normal text-slate-300"
                lookupIfMissing={rootProfile !== null}
              />
            </span>
          </button>
        {/if}
      {/snippet}
    </NetworkGraph>
  {/await}

  <!-- Floating left card (desktop) / draggable bottom sheet (mobile) -->
  {#if panelMode !== "none" && (panelMode !== "card" || activeCardRoute !== null)}
    <aside
      bind:this={sheetEl}
      onpointerdown={handleSheetPointerDown}
      aria-label={panelMode === "card"
        ? activeCardRoute?.kind === "thread"
          ? "Post thread"
          : activeCardRoute?.kind === "topic"
            ? "Topic details"
            : activeCardRoute?.kind === "cluster"
              ? "Cluster details"
              : activeCardRoute?.kind === "bridge"
                ? "Cluster connection"
                : "Profile details"
        : menuPage === "root"
          ? "Menu"
          : MENU_PAGE_TITLES[menuPage]}
      data-sheet-detent={sheetClosing ? "closed" : sheetExpanded ? "full" : "half"}
      style={mobileSheetStyleAttr}
      class={`fixed z-30 flex flex-col glass-panel overflow-hidden inset-x-0 bottom-0 rounded-t-2xl border-t pb-[env(safe-area-inset-bottom)] will-change-transform md:will-change-auto ${
        sheetDragging ? "select-none" : ""
      } ${
        panelMode === "card"
          ? `md:inset-x-auto md:left-4 md:top-[4.5rem] md:w-[320px] xl:w-[348px] md:h-auto md:max-h-none ${
              liveCardExpanded
                ? signedInAccount && canWrite
                  ? "md:bottom-[15.25rem]"
                  : "md:bottom-[13rem]"
                : "md:bottom-[5.75rem]"
            } md:rounded-2xl md:border md:pb-0 md:!transform-none`
          : `md:inset-x-auto md:bottom-auto md:left-4 md:top-[4.5rem] md:w-[320px] xl:w-[348px] md:h-auto ${
              liveCardExpanded
                ? signedInAccount && canWrite
                  ? "md:max-h-[calc(100dvh-19.75rem)]"
                  : "md:max-h-[calc(100dvh-17.5rem)]"
                : "md:max-h-[calc(100dvh-10.25rem)]"
            } md:rounded-2xl md:border md:pb-0 md:!transform-none`
      }`}
    >
      <!-- Mobile bottom-sheet grab handle (tap or drag up/down) -->
      <div
        data-sheet-handle="true"
        class="md:hidden shrink-0 pt-3 pb-2 flex items-center justify-center cursor-grab active:cursor-grabbing touch-none select-none"
        onclick={() => {
          if (suppressHandleClick) return;
          sheetExpanded = !sheetExpanded;
        }}
        role="button"
        tabindex={0}
        aria-label={sheetExpanded ? "Collapse sheet" : "Expand sheet"}
        onkeydown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            sheetExpanded = !sheetExpanded;
          }
        }}
      >
        <span class="w-11 h-1.5 rounded-full bg-slate-400/65"></span>
      </div>

      {#if panelMode === "card"}
        {#each renderedCardStack as entry (entry.key)}
          {@const isActive = activeCardRoute?.key === entry.key}
          <div
            hidden={!isActive}
            aria-hidden={!isActive}
            data-card-route-key={entry.key}
            data-card-active={isActive ? "true" : "false"}
            class={isActive ? "flex-1 min-h-0 flex flex-col" : "hidden"}
          >
            {#if entry.kind === "profile"}
              <ProfileCard
                pubKey={entry.pubKey}
                currentUser={normalizedViewAs}
                {signedInPubKey}
                {canWrite}
                isSignedInFollowing={viewerFollowedSet.has(entry.pubKey.toLowerCase())}
                {viewerFollowedSet}
                {viewerMutedSet}
                followError={isActive ? followError : null}
                onToggleFollow={handleToggleFollow}
                onToggleMute={handleToggleMute}
                onLikePost={handleLikePost}
                onRepostPost={handleRepostPost}
                onReplyPost={handleReplyPost}
                onRequireSignIn={() => openSignInModal("create-profile")}
                graphVersion={statusVersion}
                layoutVersion={statusLayoutVersion}
                ready={statusReady}
                active={isActive}
                embedded={true}
                onScrollEl={getCardScrollRef(entry.key)}
                focusedPost={focusedPost?.pubKey.toLowerCase() === entry.pubKey.toLowerCase()
                  ? focusedPost
                  : null}
                onBack={canGoBackInCard ? handleCardBack : undefined}
                onClose={closePanel}
                onOpenThread={handleOpenThread}
                clusterBadge={lookupUserCluster(entry.pubKey)}
                onOpenCluster={handleOpenClusterFromProfile}
                viewAsSelectedUser={() => handleViewAs(entry.pubKey)}
                onCenterSelectedUser={() => handleCenterUser(entry.pubKey)}
              />
            {:else if entry.kind === "thread"}
              <ThreadCard
                eventId={entry.eventId}
                address={entry.address}
                authorHint={entry.authorHint}
                relaysHint={entry.relaysHint}
                active={isActive}
                currentUser={normalizedViewAs}
                {signedInPubKey}
                {canWrite}
                {viewerFollowedSet}
                {viewerMutedSet}
                graphVersion={statusVersion}
                ready={statusReady}
                onScrollEl={getCardScrollRef(entry.key)}
                onBack={handleCardBack}
                onClose={closePanel}
                onOpenThread={handleOpenThread}
                onAuthorResolved={(pk) => handleThreadAuthorResolved(entry.key, pk)}
                onToggleFollow={handleToggleFollow}
                onToggleMute={handleToggleMute}
                onLikePost={handleLikePost}
                onRepostPost={handleRepostPost}
                onReplyPost={handleReplyPost}
                onRequireSignIn={() => openSignInModal("create-profile")}
              />
            {:else if entry.kind === "topic"}
              <TopicCard
                tag={entry.tag}
                summary={topicSummariesByTag[entry.tag] ?? null}
                active={isActive}
                currentUser={normalizedViewAs}
                {signedInPubKey}
                {canWrite}
                {viewerFollowedSet}
                {viewerMutedSet}
                onToggleFollow={handleToggleFollow}
                onToggleMute={handleToggleMute}
                onLikePost={handleLikePost}
                onRepostPost={handleRepostPost}
                onReplyPost={handleReplyPost}
                onOpenThread={handleOpenThread}
                onRequireSignIn={() => openSignInModal("create-profile")}
                onScrollEl={getCardScrollRef(entry.key)}
                onBack={canGoBackInCard ? handleCardBack : undefined}
                onClose={closePanel}
                onFocusCluster={handleFocusCluster}
                onSelectUser={onSelect}
                onSelectAuthorPost={handleSelectTopicAuthorPost}
              />
            {:else if entry.kind === "bridge"}
              <BridgeCard
                clusterA={entry.clusterA}
                clusterB={entry.clusterB}
                summary={bridgeSummariesByKey[entry.key] ?? null}
                active={isActive}
                currentUser={normalizedViewAs}
                {signedInPubKey}
                {canWrite}
                {viewerFollowedSet}
                {viewerMutedSet}
                onToggleFollow={handleToggleFollow}
                onToggleMute={handleToggleMute}
                onLikePost={handleLikePost}
                onRepostPost={handleRepostPost}
                onReplyPost={handleReplyPost}
                onOpenThread={handleOpenThread}
                onRequireSignIn={() => openSignInModal("create-profile")}
                onScrollEl={getCardScrollRef(entry.key)}
                onBack={canGoBackInCard ? handleCardBack : undefined}
                onClose={closePanel}
                onSelectCluster={handleOpenClusterFromProfile}
                onSelectUser={onSelect}
              />
            {:else}
              <ClusterCard
                clusterId={entry.clusterId}
                summary={clusterSummariesById[entry.clusterId] ?? null}
                active={isActive}
                currentUser={normalizedViewAs}
                {signedInPubKey}
                {canWrite}
                {viewerFollowedSet}
                {viewerMutedSet}
                onToggleFollow={handleToggleFollow}
                onToggleMute={handleToggleMute}
                onLikePost={handleLikePost}
                onRepostPost={handleRepostPost}
                onReplyPost={handleReplyPost}
                onOpenThread={handleOpenThread}
                onRequireSignIn={() => openSignInModal("create-profile")}
                onScrollEl={getCardScrollRef(entry.key)}
                onBack={canGoBackInCard ? handleCardBack : undefined}
                onClose={closePanel}
                onSelectBridge={(a, b) => handleSelectBridge(a, b, true)}
                onSelectUser={onSelect}
              />
            {/if}
          </div>
        {/each}
      {:else}
        <SideMenuPanel
          {menuPage}
          auth={$authState}
          {status}
          {isHomeRoot}
          onScrollEl={(el) => {
            sheetBodyEl = el;
          }}
          onNavigateMenuPage={navigateMenuPage}
          onClose={closePanel}
          onSelectUser={onSelect}
          onOpenSignIn={openSignInModal}
          onSwitchAccount={handleSignedIn}
          onSignOut={handleSignOutPrompt}
          onResetToDefault={resetToDefault}
        />
      {/if}
    </aside>
  {/if}

  {#if signInModalComponent}
    {@const SignInModal = signInModalComponent}
    <SignInModal
      open={signInModalOpen}
      initialMode={signInModalMode}
      onClose={() => {
        signInModalOpen = false;
      }}
      onSignedIn={handleSignedIn}
      onSignedOut={handleSignedOutCleanup}
      onViewAs={handleViewAs}
    />
  {/if}

  {#if hoverCardHostComponent}
    {@const ProfileHoverCardHost = hoverCardHostComponent}
    <ProfileHoverCardHost
      container={appRootEl}
      currentUser={normalizedViewAs}
      {signedInPubKey}
      {canWrite}
      {viewerFollowedSet}
      ready={statusReady}
      graphVersion={statusVersion}
      blocked={signInModalOpen}
      onToggleFollow={handleToggleFollow}
      onOpenProfile={onSelect}
      onOpenThread={handleOpenThread}
    />
  {/if}
</div>
