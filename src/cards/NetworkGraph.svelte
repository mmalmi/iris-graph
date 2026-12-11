<script lang="ts" module>
  export type MobileSheetState = "closed" | "compact" | "expanded";
</script>

<script lang="ts">
  import type { NostrEvent } from "nostr-pubsub";
  import { untrack, type Snippet } from "svelte";
  import type { CommunityBridge } from "../graph/bridges";
  import type { LayoutWorkerOut } from "../graph/layoutWorker";
  import {
    EDGE_INCOMING_CSS,
    EDGE_MUTUAL_CSS,
    EDGE_OUTGOING_CSS,
    NetworkGraphRenderer,
    type GraphColorMode,
    type ClusterSummary,
    type SpotlightSummary,
  } from "../graph/webglRenderer";
  import Avatar from "../ui/Avatar.svelte";
  import GlassCheckboxChip from "../ui/GlassCheckboxChip.svelte";
  import GlassSelect from "../ui/GlassSelect.svelte";
  import HorizontalScrollArrows from "../ui/HorizontalScrollArrows.svelte";
  import TouchFlightControls from "../ui/TouchFlightControls.svelte";
  import UserName from "../ui/UserName.svelte";
  import { hasRealDisplayName } from "../utils/coolName";
  import type {
    ClusterTopicLabel,
    ClusterTopicLabelSession,
  } from "../utils/clusterTopicLabeler";
  import { ensureExchangeRates, isFiatCurrency } from "../utils/exchangeRates";
  import { subscribeHoveredGraphUser } from "../utils/hoverHighlight";
  import { horizontalWheelScroll } from "../utils/infiniteScroll";
  import { openTopicView } from "../utils/topicFocus";
  import type { TopicSearchState } from "../utils/topicSearch";
  import { createTopicLabelSession, startTopicSearch } from "../worker/topicClient";
  import type {
    LiveActivityStats,
    LiveEventCategory,
    LiveEventPreview,
    LiveNostrActivityStream,
    LiveStreamMode,
  } from "../utils/liveActivityStream";
  import {
    MAX_FEED_AUTHORS_PER_REQ,
    requestMissingProfiles,
    subscribeLocalListActions,
  } from "../utils/liveNostr";
  import type { PostAuthorMeta } from "../utils/noteEngagementCache";
  import { LiveWhisperThrottle } from "../utils/liveWhisperThrottle";
  import {
    defaultGraphNodeLimit,
    GRAPH_NODE_LIMIT_OPTIONS,
    INFINITE_GRAPH_DISTANCE,
    INFINITE_GRAPH_NODE_LIMIT,
    MAX_FINITE_GRAPH_DISTANCE,
    settingsStore,
    VALID_GRAPH_LABEL_MODES,
    type GraphLabelMode,
  } from "../utils/settings";
  import { appSettings, exchangeRateState } from "../utils/stores";
  import { graphClient } from "../worker/graphClient";
  import type { NostrListEvent, VisualGraphPayload } from "../worker/protocol";
  import type { BridgeAccountRef, BridgeCardSummary, BridgePairRow } from "./BridgeCard.svelte";
  import type {
    ClusterCardSummary,
    ClusterConnectionPreview,
    ClusterUserPreview,
    ProfileClusterBadge,
  } from "./ClusterCard.svelte";
  import LiveWhisperPanel, { type LiveWhisperItem } from "./LiveWhisperPanel.svelte";
  import type { TopicViewAuthor, TopicViewSummary } from "./TopicCard.svelte";
  import { LIVE_CATEGORY_META } from "./WhisperEventIcon.svelte";

  const LIVE_WHISPER_DEDUP_MS = 4_000;
  const LIVE_WHISPER_MAX = 60;
  const LIVE_WHISPER_SCROLLED_MAX = 160;
  const INFINITE_DEGREE = INFINITE_GRAPH_DISTANCE;

  const COLOR_MODE_OPTIONS: readonly { value: GraphColorMode; label: string }[] = [
    { value: "clusters", label: "Clusters" },
    { value: "distance", label: "Distance" },
  ];

  const LABEL_MODE_OPTIONS: readonly { value: GraphLabelMode; label: string }[] = [
    { value: "off", label: "Off" },
    { value: "topics", label: "Topics" },
    { value: "users", label: "Top users" },
  ];

  function readTopicsQueryParam(): boolean {
    if (typeof window === "undefined") return false;
    const raw = new URLSearchParams(window.location.search).get("topics")?.trim().toLowerCase();
    return raw === "1" || raw === "true" || raw === "yes";
  }

  function readLabelModeQueryParam(): GraphLabelMode | null {
    if (typeof window === "undefined") return null;
    const raw = new URLSearchParams(window.location.search).get("labels")?.trim().toLowerCase();
    if (raw && VALID_GRAPH_LABEL_MODES.has(raw as GraphLabelMode)) {
      return raw as GraphLabelMode;
    }
    return readTopicsQueryParam() ? "topics" : null;
  }

  const initialQueryLabelMode = readLabelModeQueryParam();
  const isDev = import.meta.env.DEV;
  if (initialQueryLabelMode) {
    settingsStore.update({ graphLabelMode: initialQueryLabelMode });
  }

  function formatCompact(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
    return String(n);
  }

  function stripSnippetUrls(text: string): string {
    return text
      .replace(/https?:\/\/\S+/gi, "")
      .replace(/nostr:(?:npub|nprofile|note|nevent|naddr)1[0-9a-z]+/gi, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  interface Props {
    rootPubKey: string;
    selectedPubKey: string;
    activeTopicTag?: string | null;
    activeClusterId?: number | null;
    activeBridge?: { a: number; b: number } | null;
    centerRequest?: { pubKey: string; seq: number } | null;
    focusClusterRequest?: { clusterId: number; seq: number } | null;
    focusBridgeRequest?: { a: number; b: number; seq: number } | null;
    isDefaultRoot: boolean;
    layoutVersion: number;
    ready: boolean;
    hasOpenPanel?: boolean;
    mobileSheetState?: MobileSheetState;
    headerLeft?: Snippet;
    headerRight?: Snippet;
    liveComposerUser?: { pubKey: string; name?: string } | null;
    onPostLiveNote?: (
      content: string
    ) => Promise<{ eventId: string; irisUrl: string; event: NostrEvent } | null>;
    onFocusLivePost?: (focus: { pubKey: string; eventId?: string; event?: NostrEvent }) => void;
    onSelectUser: (pubKey: string) => void;
    onSelectCluster?: (clusterId: number) => void;
    onSelectBridge?: (clusterA: number, clusterB: number) => void;
    onTopicSummaryChange?: (summary: TopicViewSummary | null) => void;
    onClusterSummaryChange?: (summary: ClusterCardSummary | null) => void;
    onBridgeSummaryChange?: (summary: BridgeCardSummary | null) => void;
    onClusterLookupChange?: (lookup: (pubKey: string) => ProfileClusterBadge | null) => void;
    onViewAsUser: (pubKey: string) => void;
    onResetToDefault: () => void;
    onClickBackground?: () => void;
    onLiveCardExpandedChange?: (expanded: boolean) => void;
  }

  let {
    rootPubKey,
    selectedPubKey,
    activeTopicTag = null,
    activeClusterId = null,
    activeBridge = null,
    centerRequest = null,
    focusClusterRequest = null,
    focusBridgeRequest = null,
    isDefaultRoot,
    layoutVersion,
    ready,
    hasOpenPanel = false,
    mobileSheetState = "closed",
    headerLeft = undefined,
    headerRight = undefined,
    liveComposerUser = null,
    onPostLiveNote = undefined,
    onFocusLivePost = undefined,
    onSelectUser,
    onSelectCluster = undefined,
    onSelectBridge = undefined,
    onTopicSummaryChange = undefined,
    onClusterSummaryChange = undefined,
    onBridgeSummaryChange = undefined,
    onClusterLookupChange = undefined,
    onViewAsUser,
    onResetToDefault,
    onClickBackground = undefined,
    onLiveCardExpandedChange = undefined,
  }: Props = $props();

  let containerEl = $state<HTMLDivElement | null>(null);
  let chipsScrollEl = $state<HTMLDivElement | null>(null);
  let glCanvasEl = $state<HTMLCanvasElement | null>(null);
  let labelCanvasEl = $state<HTMLCanvasElement | null>(null);
  let liveScrollEl: HTMLDivElement | null = null;

  let renderer: NetworkGraphRenderer | null = null;
  let layoutWorker: Worker | null = null;
  let liveStream: LiveNostrActivityStream | null = null;
  let graphData: VisualGraphPayload | null = null;
  let runId = 0;
  let lastGraphClickPubKey: string | null = null;
  let prevSyncedPubKey = untrack(() => selectedPubKey);
  let pendingCenterPubKey: string | null = null;
  let lastCenterSeq = 0;
  let lastFocusClusterSeq = 0;
  let lastFocusBridgeSeq = 0;
  let bridgePairsRequestSeq = 0;
  let liveStickToBottom = true;
  let liveProgrammaticScrollUntil = 0;
  let pendingLive: LiveWhisperItem[] = [];
  const liveWhisperThrottle = new LiveWhisperThrottle();
  const pendingLiveLists = new Map<string, NostrListEvent>();
  let liveListFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let pubKeyIndexMap: ReadonlyMap<string, number> = new Map<string, number>();
  let liveFeedSeq = 0;
  let topicLabelSession: ClusterTopicLabelSession | null = null;
  let topicLabelGeneration = 0;
  let hoverClusterHideTimer: ReturnType<typeof setTimeout> | null = null;
  let hoverCardPointerInside = false;

  function cancelClusterHoverHide() {
    if (hoverClusterHideTimer !== null) {
      clearTimeout(hoverClusterHideTimer);
      hoverClusterHideTimer = null;
    }
  }

  function dismissClusterHover() {
    cancelClusterHoverHide();
    hoverCardPointerInside = false;
    hoveredCluster = null;
  }

  function scheduleClusterHoverHide(delayMs = 180) {
    cancelClusterHoverHide();
    hoverClusterHideTimer = setTimeout(() => {
      hoverClusterHideTimer = null;
      if (!hoverCardPointerInside) {
        hoveredCluster = null;
      }
    }, delayMs);
  }

  let liveOpenedAt = $state(Date.now());
  let pointerLocked = $state(false);
  let isTouchDevice = $state(
    typeof window !== "undefined" &&
      (window.matchMedia?.("(pointer: coarse)").matches === true ||
        (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0))
  );
  let isMobileViewport = $state(typeof window !== "undefined" && window.innerWidth < 768);
  let mobileLiveOpen = $state(false);
  let liveStats = $state<LiveActivityStats | null>(null);
  let liveFeed = $state<LiveWhisperItem[]>([]);
  let livePinned = $state(true);
  let liveUnreadCount = $state(0);
  let liveNoteDraft = $state("");
  let livePostError = $state<string | null>(null);
  let extracting = $state(false);
  let extractProgress = $state(0);
  let extractStage = $state("");
  let fps = $state(0);
  let hasSelection = $state(false);
  let spotlight = $state<SpotlightSummary | null>(null);
  let spotlightRequestGen = 0;
  let lastSpotlightFetchPubKey = "";
  let clusterCount = $state(0);
  let clustersRevision = $state(0);
  let bridgesRevision = $state(0);
  let graphDataRevision = $state(0);
  let clusterTopicLabelsMap = $state<Map<number, ClusterTopicLabel>>(new Map());
  let hoveredCluster = $state<{
    id: number;
    anchorX: number;
    anchorY: number;
    anchorH: number;
  } | null>(null);
  let hoveredBridge = $state<{
    link: CommunityBridge;
    anchorX: number;
    anchorY: number;
  } | null>(null);
  let bridgePairsState = $state<{
    key: string;
    a: number;
    b: number;
    pairs: Uint32Array;
    dirs: Uint8Array;
    total: number;
    loading: boolean;
  } | null>(null);
  let topicSearch = $state<TopicSearchState | null>(null);
  let clusterSummaryById = new Map<number, ClusterSummary>();
  let layoutSettleMs = $state(0);
  let meta = $state<{
    nodeCount: number;
    pairCount: number;
    userCountByDistance: number[];
    extractMs: number;
  }>({
    nodeCount: 0,
    pairCount: 0,
    userCountByDistance: [],
    extractMs: 0,
  });

  const showDistance = $derived($appSettings.graphMaxDistance);
  const nodeLimit = $derived($appSettings.graphNodeLimit ?? defaultGraphNodeLimit());
  const colorMode = $derived($appSettings.graphColorMode);
  const showAvatars = $derived($appSettings.showAvatars);
  const labelMode = $derived($appSettings.graphLabelMode);
  const showClusterLabels = $derived(labelMode === "users");
  const showClusterTopics = $derived(labelMode === "topics");
  const is3D = $derived($appSettings.graphIs3D);
  const flyMode3D = $derived($appSettings.graph3DFlyMode);
  const primaryCurrency = $derived($appSettings.primaryCurrency);
  const liveEnabled = $derived($appSettings.liveEnabled);
  const liveFeedOpen = $derived(
    isMobileViewport ? mobileLiveOpen : ($appSettings.liveFeedOpen ?? true)
  );

  // Ensure fiat exchange rates are fetched when primary currency is fiat.
  $effect(() => {
    if (isFiatCurrency(primaryCurrency)) {
      void ensureExchangeRates(primaryCurrency);
    }
  });

  // Track mobile viewport / touch capability changes on resize.
  $effect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => {
      const mobile = window.innerWidth < 768;
      if (mobile && !isMobileViewport) mobileLiveOpen = false;
      isMobileViewport = mobile;
      isTouchDevice =
        window.matchMedia?.("(pointer: coarse)").matches === true ||
        (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  });

  // Mount WebGL renderer & layout worker once canvases are bound.
  $effect(() => {
    const glCanvas = glCanvasEl;
    const labelCanvas = labelCanvasEl;
    const container = containerEl;
    if (!glCanvas || !labelCanvas) return;

    const r = new NetworkGraphRenderer(glCanvas, labelCanvas, {
      onHoverNode: (index) => {
        if (index < 0) return;
        const d = graphData;
        if (!d || !d.pubKeys[index]) return;
        const pk = d.pubKeys[index];
        graphClient.prefetchProfileCard(pk);
        const alreadyChecked =
          d.profileChecked?.[index] === 1 || graphClient.isProfileRecentlyChecked(pk);
        if (
          !alreadyChecked &&
          (!hasRealDisplayName(d.names[index], d.nip05s[index]) || !d.pictures[index])
        ) {
          requestMissingProfiles([pk], (profile) => {
            void graphClient.upsertProfile(profile);
          });
        }
      },
      onHoverCluster: (clusterId, anchorX, anchorY, anchorH) => {
        if (clusterId < 0) {
          scheduleClusterHoverHide(180);
        } else {
          cancelClusterHoverHide();
          hoveredCluster = { id: clusterId, anchorX, anchorY, anchorH };
        }
      },
      onClickCluster: (clusterId) => {
        dismissClusterHover();
        hoveredBridge = null;
        untrack(() => onSelectCluster)?.(clusterId);
      },
      onHoverBridge: (preview) => {
        if (!preview) {
          hoveredBridge = null;
        } else {
          dismissClusterHover();
          hoveredBridge = preview;
        }
      },
      onClickBridge: (link) => {
        dismissClusterHover();
        hoveredBridge = null;
        const curCid = untrack(() => activeClusterId);
        const a = curCid !== null && (link.a === curCid || link.b === curCid) ? curCid : link.a;
        const b = a === link.a ? link.b : link.a;
        untrack(() => onSelectBridge)?.(a, b);
      },
      onClickNode: (index, liveEvent) => {
        dismissClusterHover();
        hoveredBridge = null;
        const d = graphData;
        if (!d || !d.pubKeys[index]) return;
        const focusCb = untrack(() => onFocusLivePost);
        if (liveEvent?.eventId && focusCb) {
          const targetPk = (liveEvent.pubKey || d.pubKeys[index]).toLowerCase();
          lastGraphClickPubKey = targetPk;
          focusCb({
            pubKey: targetPk,
            eventId: liveEvent.eventId,
            event: liveEvent.event as NostrEvent | undefined,
          });
          return;
        }
        lastGraphClickPubKey = d.pubKeys[index];
        untrack(() => onSelectUser)(d.pubKeys[index]);
      },
      onClickBackground: () => {
        dismissClusterHover();
        hoveredBridge = null;
        untrack(() => onClickBackground)?.();
      },
      onSelectionChange: (index) => {
        hasSelection = index >= 0;
      },
      onSpotlightChange: (summary) => {
        spotlight = summary;
        if (!summary) {
          spotlightRequestGen++;
          lastSpotlightFetchPubKey = "";
          return;
        }
        const pk = summary.pubKey.toLowerCase();
        if (pk === lastSpotlightFetchPubKey) return;
        lastSpotlightFetchPubKey = pk;
        const gen = ++spotlightRequestGen;
        void graphClient
          .getSpotlightConnections(pk)
          .then((res) => {
            if (gen === spotlightRequestGen) {
              r.setSpotlightConnections(res);
            }
          })
          .catch(() => {});
      },
      onClustersChange: (clusters, overviewCount) => {
        clusterCount = overviewCount;
        clusterSummaryById = new Map(clusters.map((c) => [c.id, c]));
        hoveredCluster = null;
        hoveredBridge = null;
        clustersRevision++;
      },
      onPointerLockChange: (locked) => {
        pointerLocked = locked;
      },
      canLockPointerOnEmptyClick: () => !untrack(() => hasOpenPanel),
      onRequestVisibleProfiles: (pubKeys) => {
        if (pubKeys.length === 0) return;
        requestMissingProfiles(
          pubKeys,
          (profile) => {
            void graphClient.upsertProfile(profile);
          },
          {
            onSettled: ({ requested, received, completedSources }) => {
              if (completedSources > 0) {
                graphClient.markProfilesChecked(requested);
              } else {
                const receivedSet = new Set(received);
                const failed = requested.filter((pk) => !receivedSet.has(pk));
                if (failed.length > 0) {
                  r.releaseFailedViewportProfiles(failed);
                }
              }
            },
          }
        );
      },
      onRequestClusterTopics: (clusterIds) => {
        if (!untrack(() => showClusterTopics) || clusterIds.length === 0) return;
        const session = topicLabelSession;
        if (!session) return;
        const extraReqs = r.getClusterSampleRequestsForIds(clusterIds, 12);
        if (extraReqs.length === 0) {
          r.markClusterTopicsSettled(clusterIds);
          return;
        }
        const returnedSet = new Set(extraReqs.map((q) => q.clusterId));
        const emptyIds = clusterIds.filter((cid) => !returnedSet.has(cid));
        if (emptyIds.length > 0) {
          r.markClusterTopicsSettled(emptyIds);
        }
        session.addClusters(extraReqs);
      },
      onFps: (val) => {
        fps = val;
      },
    });
    r.set3DFlyMode(settingsStore.getState().graph3DFlyMode);
    renderer = r;

    const worker = new Worker(new URL("../graph/layoutWorker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (event: MessageEvent<LayoutWorkerOut>) => {
      const msg = event.data;
      if (msg.runId !== runId) return;
      if (msg.type === "progress") {
        const mapped = 0.4 + msg.progress * 0.59;
        if (mapped > extractProgress) extractProgress = mapped;
        if (msg.stage) extractStage = msg.stage;
      } else if (msg.type === "clusters") {
        r.setClusters(
          msg.clusterIds,
          msg.clusterCount,
          msg.clusterSizes,
          msg.rootClusterIds,
          msg.rootClusterShares,
          msg.subClusterIds
        );
        if (msg.bridges) {
          r.setBridges(msg.bridges);
          bridgesRevision++;
        }
      } else if (msg.type === "bridges") {
        r.setBridges(msg.bridges);
        bridgesRevision++;
      } else if (msg.type === "bridgePairs") {
        if (msg.requestId === bridgePairsRequestSeq) {
          const key = `${Math.min(msg.a, msg.b)}:${Math.max(msg.a, msg.b)}`;
          bridgePairsState = {
            key,
            a: msg.a,
            b: msg.b,
            pairs: msg.pairs,
            dirs: msg.dirs,
            total: msg.total,
            loading: false,
          };
        }
      } else if (msg.type === "positions") {
        r.updatePositions(msg.positions);
        if (typeof msg.settleMs === "number") {
          layoutSettleMs = msg.settleMs;
        }
        extracting = false;
        extractProgress = 1;
        extractStage = "";
        if (pendingCenterPubKey && r.focusPubKey(pendingCenterPubKey)) {
          pendingCenterPubKey = null;
        }
      }
    };
    layoutWorker = worker;

    const ro = new ResizeObserver(() => r.resize());
    if (container) ro.observe(container);
    const unsubExternalHover = subscribeHoveredGraphUser((pubKey) => {
      r.setExternalHoverPubKey(pubKey);
    });

    return () => {
      unsubExternalHover();
      cancelClusterHoverHide();
      ro.disconnect();
      if (liveListFlushTimer !== null) {
        clearTimeout(liveListFlushTimer);
        liveListFlushTimer = null;
      }
      pendingLiveLists.clear();
      liveStream?.destroy();
      liveStream = null;
      worker.postMessage({ type: "stop" });
      worker.terminate();
      layoutWorker = null;
      r.destroy();
      renderer = null;
    };
  });

  // Escape clears spotlight first, then closes active card / selection cleanly.
  $effect(() => {
    const curSpotlight = spotlight;
    const curHasSelection = hasSelection;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (renderer?.isPointerLocked() || renderer?.wasPointerLockJustExited()) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      if (curSpotlight) {
        renderer?.clearSpotlight();
      } else if (curHasSelection) {
        renderer?.clearSelection();
        onClickBackground?.();
      } else {
        onClickBackground?.();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Clear hover tooltip when opening a topic, cluster, or bridge route.
  $effect(() => {
    if (activeTopicTag || activeClusterId !== null || activeBridge !== null) {
      hoveredCluster = null;
      if (activeBridge !== null || activeTopicTag) {
        hoveredBridge = null;
      }
    }
  });

  // Sync active cluster & active bridge state into renderer so cluster connections render ONLY when active.
  $effect(() => {
    void clustersRevision;
    void bridgesRevision;
    renderer?.setActiveClusterId(activeClusterId ?? -1);
  });

  $effect(() => {
    void clustersRevision;
    void bridgesRevision;
    renderer?.setActiveBridge(activeBridge);
  });

  // Request real cross-cluster follow pairs on demand when a BridgeCard is open.
  $effect(() => {
    void clustersRevision;
    void bridgesRevision;
    const b = activeBridge;
    const w = layoutWorker;
    if (!b || !w) {
      bridgePairsState = null;
      return;
    }
    const key = `${Math.min(b.a, b.b)}:${Math.max(b.a, b.b)}`;
    const reqId = ++bridgePairsRequestSeq;
    bridgePairsState = {
      key,
      a: b.a,
      b: b.b,
      pairs: new Uint32Array(0),
      dirs: new Uint8Array(0),
      total: 0,
      loading: true,
    };
    w.postMessage({ type: "getBridgePairs", requestId: reqId, a: b.a, b: b.b, limit: 160 });
  });

  // Run bandwidth-optimized single-REQ `#hashtag` Topic View search and sparkle matching authors.
  $effect(() => {
    const tag = activeTopicTag;
    const rev = graphDataRevision;
    const r = renderer;
    if (!tag || rev <= 0 || !r) {
      topicSearch = null;
      r?.setTopicHighlight(null);
      return;
    }
    const pkMap = pubKeyIndexMap;
    if (pkMap.size === 0) {
      topicSearch = null;
      r.setTopicHighlight(null);
      return;
    }

    const cancel = startTopicSearch(tag, pkMap, {
      onUpdate: (state) => {
        topicSearch = state;
        r.setTopicHighlight(state.matchedIndices);
        // Fire warm-gold sparkles for newly matched authors (capped per wave to stay 60fps)
        const sparkles = state.sparkleIndices;
        const limit = Math.min(sparkles.length, 48);
        for (let i = 0; i < limit; i++) {
          r.triggerTwinkle(sparkles[i], [1.0, 0.84, 0.36], 1.35);
        }
      },
    });
    return () => {
      cancel();
      r.setTopicHighlight(null);
    };
  });

  // Sync external active-user selection (Search / Explore / URL / Close card) into graph.
  $effect(() => {
    const cur = selectedPubKey;
    const prev = prevSyncedPubKey;
    prevSyncedPubKey = cur;
    if (cur === prev) return;

    if (!cur) {
      renderer?.clearSelection();
      return;
    }
    if (lastGraphClickPubKey === cur) {
      lastGraphClickPubKey = null;
      return;
    }
    renderer?.setSelectedPubKey(cur, true);
  });

  // Smoothly center the camera on a user selected from Search if present in the rendered graph.
  $effect(() => {
    const req = centerRequest;
    if (!req || req.seq === lastCenterSeq) return;
    lastCenterSeq = req.seq;
    renderer?.focusPubKey(req.pubKey.toLowerCase());
    pendingCenterPubKey = null;
  });

  // Smoothly focus a cluster requested by the unified TopicCard.
  $effect(() => {
    const req = focusClusterRequest;
    if (!req || req.seq === lastFocusClusterSeq) return;
    lastFocusClusterSeq = req.seq;
    renderer?.focusCluster(req.clusterId);
  });

  // Smoothly frame a bridge requested from ClusterCard or history navigation.
  $effect(() => {
    const req = focusBridgeRequest;
    if (!req || req.seq === lastFocusBridgeSeq) return;
    lastFocusBridgeSeq = req.seq;
    renderer?.focusBridge(req.a, req.b);
  });

  $effect(() => {
    const mode3D = is3D;
    renderer?.setMode(mode3D);
    layoutWorker?.postMessage({ type: "setMode", is3D: mode3D });
  });

  $effect(() => {
    renderer?.set3DFlyMode(flyMode3D);
  });

  $effect(() => {
    renderer?.setColorMode(colorMode);
  });

  $effect(() => {
    renderer?.setShowAvatars(showAvatars);
  });

  $effect(() => {
    renderer?.setShowClusterLabels(showClusterLabels);
  });

  $effect(() => {
    renderer?.setShowClusterTopicLabels(showClusterTopics);
  });

  $effect(() => {
    const enabled = showClusterTopics;
    const rev = clustersRevision;
    const r = renderer;
    topicLabelSession?.cancel();
    topicLabelSession = null;
    const gen = ++topicLabelGeneration;
    if (!enabled || rev <= 0 || !r) {
      clusterTopicLabelsMap = new Map();
      hoveredCluster = null;
      return;
    }
    const reqs = r.getClusterSampleRequests(28, 16);
    if (reqs.length === 0) {
      return;
    }
    const initialIds = reqs.map((q) => q.clusterId);
    r.markClusterTopicsRequested(initialIds);
    const session = createTopicLabelSession({
      onUpdate: (labels) => {
        if (gen !== topicLabelGeneration) return;
        r.setClusterTopicLabels(labels);
        clusterTopicLabelsMap = new Map(labels);
      },
      onClustersSettled: (settledIds) => {
        if (gen !== topicLabelGeneration) return;
        r.markClusterTopicsSettled(settledIds);
      },
      onDone: (labels) => {
        if (gen !== topicLabelGeneration) return;
        r.setClusterTopicLabels(labels);
        clusterTopicLabelsMap = new Map(labels);
      },
    });
    topicLabelSession = session;
    session.addClusters(reqs);
    return () => {
      topicLabelGeneration++;
      session.cancel();
      if (topicLabelSession === session) {
        topicLabelSession = null;
      }
    };
  });

  // Refresh active spotlight connections in place if a live kind 3/10000 event updates the spotlighted user.
  $effect(() => {
    return graphClient.subscribeListUpdates((affected) => {
      const cur = spotlight;
      const r = renderer;
      if (!cur || !r) return;
      const pk = cur.pubKey.toLowerCase();
      if (!affected.has(pk)) return;
      const gen = ++spotlightRequestGen;
      void graphClient
        .getSpotlightConnections(pk)
        .then((res) => {
          if (gen === spotlightRequestGen) {
            r.setSpotlightConnections(res);
          }
        })
        .catch(() => {});
    });
  });

  // Update graph canvas labels, avatars, and local subgraph cache in-place on live kind 0 updates.
  $effect(() => {
    return graphClient.subscribeProfiles((profile) => {
      renderer?.updateProfile(profile);
      const pk = profile.pubKey.toLowerCase();
      const d = graphData;
      if (d) {
        const idx = pubKeyIndexMap.get(pk);
        if (idx !== undefined && d.pubKeys[idx] === pk) {
          if (profile.name) d.names[idx] = profile.name;
          if (profile.nip05) d.nip05s[idx] = profile.nip05;
          if (profile.picture) d.pictures[idx] = profile.picture;
        }
      }
    });
  });

  // Connect nostr-pubsub (relays + P2P) whenever Live is enabled.
  const effectiveLiveMode = $derived<LiveStreamMode>(liveEnabled ? "live" : "off");

  $effect(() => {
    const isReady = ready;
    const mode = effectiveLiveMode;
    if (!isReady) return;
    if (mode === "off") {
      liveStream?.setMode("off");
      renderer?.clearLiveEffects();
      liveStats = null;
      return;
    }

    let cancelled = false;
    if (liveStream) {
      if (graphData) {
        liveStream.setGraphIndex(
          graphData.pubKeys,
          graphData.overmutedPubKeys,
          graphData.pubKeyToIndex
        );
      }
      liveStream.setMode(mode);
      return;
    }

    const pushWhisper = (
      srcIdx: number,
      category: LiveEventCategory,
      dstIdx?: number,
      preview?: LiveEventPreview,
      extra?: {
        explicitDst?: {
          pubKey: string;
          idx: number;
          name?: string;
          nip05?: string;
          picture?: string | null;
          distance?: number;
          mutual?: number;
        };
        actionLabel?: string;
        bypassGlobalThrottle?: boolean;
        bypassAuthorCooldown?: boolean;
        bypassAllThrottle?: boolean;
      }
    ): boolean => {
      const d = graphData;
      if (!d || !d.pubKeys[srcIdx]) return false;
      const srcPubKey = d.pubKeys[srcIdx];
      const srcName = d.names[srcIdx] || "";
      const srcNip05 = d.nip05s[srcIdx] || undefined;
      const srcPicture = d.pictures[srcIdx] ?? null;
      const srcDistance = d.distances[srcIdx] ?? 1000;
      const srcMutual = d.mutualFriendCounts[srcIdx] ?? 0;
      const hasExplicitDst = Boolean(extra?.explicitDst?.pubKey);
      const hasIdxDst = !hasExplicitDst && dstIdx !== undefined && Boolean(d.pubKeys[dstIdx]);
      const dstPubKey = hasExplicitDst
        ? extra!.explicitDst!.pubKey
        : hasIdxDst
          ? d.pubKeys[dstIdx!]
          : undefined;
      const resolvedDstIdx = hasExplicitDst
        ? extra!.explicitDst!.idx
        : hasIdxDst
          ? dstIdx
          : undefined;
      const dstName = hasExplicitDst
        ? extra!.explicitDst!.name
        : hasIdxDst
          ? d.names[dstIdx!] || ""
          : undefined;
      const dstNip05 = hasExplicitDst
        ? extra!.explicitDst!.nip05
        : hasIdxDst
          ? d.nip05s[dstIdx!] || undefined
          : undefined;
      const dstPicture = hasExplicitDst
        ? extra!.explicitDst!.picture
        : hasIdxDst
          ? (d.pictures[dstIdx!] ?? null)
          : undefined;
      const dstDistance = hasExplicitDst
        ? extra!.explicitDst!.distance
        : hasIdxDst
          ? (d.distances[dstIdx!] ?? 1000)
          : undefined;
      const dstMutual = hasExplicitDst
        ? extra!.explicitDst!.mutual
        : hasIdxDst
          ? (d.mutualFriendCounts[dstIdx!] ?? 0)
          : undefined;
      const now = Date.now();
      if (extra?.bypassAllThrottle) {
        liveWhisperThrottle.recordAccepted(srcPubKey, now);
      } else if (
        !liveWhisperThrottle.allow(srcPubKey, now, {
          bypassGlobal: extra?.bypassGlobalThrottle,
          bypassAuthorCooldown: extra?.bypassAuthorCooldown,
        })
      ) {
        return false;
      }
      const id = ++liveFeedSeq;
      const nextItem: LiveWhisperItem = {
        id,
        ts: now,
        category,
        preview,
        srcIdx,
        srcPubKey,
        srcName,
        srcNip05,
        srcPicture,
        srcDistance,
        srcMutual,
        dstIdx: resolvedDstIdx,
        dstPubKey,
        dstName,
        dstNip05,
        dstPicture,
        dstDistance,
        dstMutual,
        actionLabel: extra?.actionLabel,
      };
      const dedupMatch = (item: LiveWhisperItem) =>
        (preview?.irisUrl && item.preview?.irisUrl === preview.irisUrl) ||
        (now - item.ts < LIVE_WHISPER_DEDUP_MS &&
          item.srcPubKey === srcPubKey &&
          item.dstPubKey === dstPubKey &&
          item.category === category &&
          item.actionLabel === extra?.actionLabel);

      if (!liveStickToBottom) {
        pendingLive = [...pendingLive.filter((item) => !dedupMatch(item)), nextItem].slice(
          -LIVE_WHISPER_SCROLLED_MAX
        );
        liveUnreadCount = pendingLive.length;
        return true;
      }

      liveFeed = [
        ...untrack(() => liveFeed).filter((item) => !dedupMatch(item)),
        nextItem,
      ].slice(-LIVE_WHISPER_MAX);
      return true;
    };

    import("../utils/liveActivityStream")
      .then(({ LIVE_CATEGORY_RGB, LiveNostrActivityStream }) => {
        if (cancelled) return;
        let stream = liveStream;
        if (!stream) {
          stream = new LiveNostrActivityStream({
            onTwinkle: (nodeIdx, category, fromP2P, preview) => {
              if (
                (preview?.kind === 3 || preview?.kind === 10000) &&
                settingsStore.getState().relayGraphUpdates
              ) {
                return;
              }
              const catMeta = LIVE_CATEGORY_META[category];
              const glyph = preview?.reactionEmoji || catMeta.glyph;
              const d = graphData;
              const actorPk = d?.pubKeys[nodeIdx]?.toLowerCase();
              const targetPk = (
                preview?.event?.pubkey ??
                (category === "reaction" || category === "repost" || category === "zap"
                  ? preview?.targetPubKey ?? actorPk
                  : actorPk)
              )?.toLowerCase();
              const eventId = preview?.event?.id ?? preview?.eventId;
              const eventContext =
                targetPk && eventId
                  ? { pubKey: targetPk, eventId, event: preview?.event }
                  : undefined;
              renderer?.triggerTwinkle(
                nodeIdx,
                LIVE_CATEGORY_RGB[category],
                fromP2P ? 1.25 : 1.0,
                glyph,
                false,
                eventContext
              );
              pushWhisper(nodeIdx, category, undefined, preview);
            },
            onMention: (srcIdx, dstIdx, category, _fromP2P, preview) => {
              const catMeta = LIVE_CATEGORY_META[category];
              const glyph = preview?.reactionEmoji || catMeta.glyph;
              const sparkleIcon =
                category === "reaction"
                  ? {
                      kind: "reaction" as const,
                      emoji: preview?.reactionEmoji,
                      emojiUrl: preview?.reactionEmojiUrl,
                    }
                  : category === "zap"
                    ? { kind: "zap" as const }
                    : category === "repost"
                      ? { kind: "repost" as const }
                      : { kind: "reply" as const };
              const d = graphData;
              const srcPk = d?.pubKeys[srcIdx]?.toLowerCase();
              const dstPk = d?.pubKeys[dstIdx]?.toLowerCase();
              const targetPk = (
                preview?.event?.pubkey ??
                (category === "reaction" || category === "repost" || category === "zap"
                  ? preview?.targetPubKey ?? dstPk ?? srcPk
                  : srcPk)
              )?.toLowerCase();
              const eventId = preview?.event?.id ?? preview?.eventId;
              const eventContext =
                targetPk && eventId
                  ? { pubKey: targetPk, eventId, event: preview?.event }
                  : undefined;
              renderer?.triggerMention(
                srcIdx,
                dstIdx,
                LIVE_CATEGORY_RGB[category],
                glyph,
                sparkleIcon,
                eventContext
              );
              pushWhisper(srcIdx, category, dstIdx, preview);
            },
            onProfile: (profile) => {
              void graphClient.upsertProfile(profile);
            },
            onListEvent: (event) => {
              if (!settingsStore.getState().relayGraphUpdates) return;
              const key = `${event.kind}:${event.pubkey.toLowerCase()}`;
              const prev = pendingLiveLists.get(key);
              if (!prev || event.created_at > prev.created_at) {
                pendingLiveLists.set(key, event);
              }
              if (liveListFlushTimer === null) {
                liveListFlushTimer = setTimeout(() => {
                  liveListFlushTimer = null;
                  if (pendingLiveLists.size === 0) return;
                  const batch = Array.from(pendingLiveLists.values());
                  pendingLiveLists.clear();
                  const curRoot = untrack(() => rootPubKey).toLowerCase();
                  const affectsRoot = batch.some((ev) => ev.pubkey.toLowerCase() === curRoot);
                  void graphClient.applyEventsWithDiffs(batch, affectsRoot).then(({ diffs }) => {
                    const d = graphData;
                    if (!d || diffs.length === 0) return;
                    for (const diff of diffs) {
                      const srcPk = diff.pubkey.toLowerCase();
                      const srcIdx = pubKeyIndexMap.get(srcPk) ?? -1;
                      if (srcIdx < 0) continue;
                      const isMute = diff.kind === 10000;
                      const isUnfollow = diff.action === "unfollowed";
                      const icon = isMute
                        ? ("mute" as const)
                        : isUnfollow
                          ? ("unfollow" as const)
                          : ("follow" as const);
                      if (diff.action && diff.targetPubKey) {
                        const targetPk = diff.targetPubKey.toLowerCase();
                        const dstIdx = pubKeyIndexMap.get(targetPk) ?? -1;
                        const explicitDst =
                          dstIdx >= 0
                            ? {
                                pubKey: targetPk,
                                idx: dstIdx,
                                name: d.names[dstIdx] || diff.targetProfile?.name || "",
                                nip05: d.nip05s[dstIdx] || diff.targetProfile?.nip05,
                                picture: d.pictures[dstIdx] ?? diff.targetProfile?.picture ?? null,
                                distance: d.distances[dstIdx] ?? diff.targetDistance ?? 1000,
                                mutual: d.mutualFriendCounts[dstIdx] ?? diff.targetMutual ?? 0,
                              }
                            : {
                                pubKey: targetPk,
                                idx: -1,
                                name: diff.targetProfile?.name || "",
                                nip05: diff.targetProfile?.nip05,
                                picture: diff.targetProfile?.picture ?? null,
                                distance: diff.targetDistance ?? 1000,
                                mutual: diff.targetMutual ?? 0,
                              };
                        const shownInFeed = pushWhisper(
                          srcIdx,
                          "other",
                          undefined,
                          { kind: diff.kind, icon },
                          {
                            explicitDst,
                            actionLabel: diff.action,
                            bypassGlobalThrottle: true,
                            bypassAuthorCooldown: true,
                          }
                        );
                        if (shownInFeed) {
                          const rgb: [number, number, number] =
                            isMute || isUnfollow ? [0.98, 0.44, 0.52] : [0.65, 0.55, 0.98];
                          if (dstIdx >= 0) {
                            renderer?.triggerMention(
                              srcIdx,
                              dstIdx,
                              rgb,
                              isUnfollow ? "−" : "",
                              { kind: isMute ? "mute" : isUnfollow ? "unfollow" : "follow" }
                            );
                          } else {
                            renderer?.triggerTwinkle(srcIdx, rgb, 1.0, isUnfollow ? "−" : "+");
                          }
                        }
                      } else {
                        const shownInFeed = pushWhisper(
                          srcIdx,
                          "other",
                          undefined,
                          {
                            kind: diff.kind,
                            icon,
                            text: isMute ? "updated mutes" : "updated follows",
                          },
                          {
                            bypassGlobalThrottle: true,
                            bypassAuthorCooldown: true,
                          }
                        );
                        if (shownInFeed) {
                          renderer?.triggerTwinkle(
                            srcIdx,
                            isMute ? [0.98, 0.44, 0.52] : [0.65, 0.55, 0.98],
                            0.95,
                            ""
                          );
                        }
                      }
                    }
                  });
                }, 120);
              }
            },
            onStats: (stats) => {
              const prev = untrack(() => liveStats);
              if (
                prev &&
                prev.mode === stats.mode &&
                prev.connectedRelays === stats.connectedRelays &&
                prev.totalRelays === stats.totalRelays &&
                prev.peerCount === stats.peerCount &&
                prev.totalMatched === stats.totalMatched &&
                prev.p2pMatched === stats.p2pMatched
              ) {
                return;
              }
              liveStats = stats;
            },
          });
          liveStream = stream;
        }
        if (graphData) {
          stream.setGraphIndex(
            graphData.pubKeys,
            graphData.overmutedPubKeys,
            graphData.pubKeyToIndex
          );
        }
        stream.setMode(mode);
      })
      .catch((err) => {
        console.warn("Live Nostr stream unavailable:", err);
      });

    return () => {
      cancelled = true;
    };
  });

  // Mirror local signed-in user follow/unfollow/mute actions into the Live activity feed immediately.
  $effect(() => {
    if (!liveEnabled) return;
    return subscribeLocalListActions((ev) => {
      const srcPk = ev.srcPubKey.toLowerCase();
      const targetPk = ev.targetPubKey.toLowerCase();
      const d = graphData;
      const srcIdx = pubKeyIndexMap.get(srcPk) ?? -1;
      const dstIdx = pubKeyIndexMap.get(targetPk) ?? -1;
      const srcKnown = graphClient.getKnownProfile(srcPk);
      const dstKnown = graphClient.getKnownProfile(targetPk);
      const isMute = ev.kind === 10000;
      const isUnfollow = ev.action === "unfollowed";
      const icon = isMute ? ("mute" as const) : isUnfollow ? ("unfollow" as const) : ("follow" as const);
      const now = Date.now();
      liveWhisperThrottle.recordAccepted(srcPk, now);
      const id = ++liveFeedSeq;
      const nextItem: LiveWhisperItem = {
        id,
        ts: now,
        category: "other",
        preview: { kind: ev.kind, icon },
        srcIdx,
        srcPubKey: srcPk,
        srcName: (srcIdx >= 0 && d ? d.names[srcIdx] : "") || srcKnown?.name || "",
        srcNip05: (srcIdx >= 0 && d ? d.nip05s[srcIdx] || undefined : undefined) ?? srcKnown?.nip05,
        srcPicture: (srcIdx >= 0 && d ? d.pictures[srcIdx] : undefined) ?? srcKnown?.picture ?? null,
        srcDistance: srcIdx >= 0 && d ? (d.distances[srcIdx] ?? 1000) : srcPk === rootPubKey.toLowerCase() ? 0 : 1000,
        srcMutual: srcIdx >= 0 && d ? (d.mutualFriendCounts[srcIdx] ?? 0) : 0,
        dstIdx,
        dstPubKey: targetPk,
        dstName: (dstIdx >= 0 && d ? d.names[dstIdx] : "") || dstKnown?.name || "",
        dstNip05: (dstIdx >= 0 && d ? d.nip05s[dstIdx] || undefined : undefined) ?? dstKnown?.nip05,
        dstPicture: (dstIdx >= 0 && d ? d.pictures[dstIdx] : undefined) ?? dstKnown?.picture ?? null,
        dstDistance: dstIdx >= 0 && d ? (d.distances[dstIdx] ?? 1000) : 1000,
        dstMutual: dstIdx >= 0 && d ? (d.mutualFriendCounts[dstIdx] ?? 0) : 0,
        actionLabel: ev.action,
      };
      const dedupMatch = (item: LiveWhisperItem) =>
        now - item.ts < LIVE_WHISPER_DEDUP_MS &&
        item.srcPubKey === srcPk &&
        item.dstPubKey === targetPk &&
        item.category === "other" &&
        item.actionLabel === ev.action;
      if (!liveStickToBottom) {
        pendingLive = [...pendingLive.filter((item) => !dedupMatch(item)), nextItem].slice(
          -LIVE_WHISPER_SCROLLED_MAX
        );
        liveUnreadCount = pendingLive.length;
        return;
      }
      liveFeed = [...untrack(() => liveFeed).filter((item) => !dedupMatch(item)), nextItem].slice(
        -LIVE_WHISPER_MAX
      );
    });
  });

  // Only reset live event history when the root perspective itself changes.
  $effect(() => {
    void rootPubKey;
    liveFeed = [];
    pendingLive = [];
    liveWhisperThrottle.reset();
    liveOpenedAt = Date.now();
    liveStickToBottom = true;
    livePinned = true;
    liveUnreadCount = 0;
  });

  // Extract visual subgraph from graphWorker and patch or start fresh layout.
  let lastExtractKey = "";
  let renderedScope = "";
  $effect(() => {
    const isReady = ready;
    const root = rootPubKey;
    const lv = layoutVersion;
    const maxDist = showDistance;
    const limit = nodeLimit;
    if (!isReady) return;
    const scope = `${root}:${maxDist}:${limit}`;
    const extractKey = `${scope}:${lv}`;
    if (extractKey === lastExtractKey) return;
    lastExtractKey = extractKey;
    let cancelled = false;
    const myRunId = ++runId;
    // Live updates preserve positions. An explicit change of distance or user
    // limit defines a different graph and needs its own community detection.
    const canTryPatch =
      scope === renderedScope &&
      graphData !== null &&
      graphData.pubKeys[graphData.rootIndex]?.toLowerCase() === root.toLowerCase() &&
      Boolean(renderer?.hasReadyLayout());
    if (!canTryPatch) {
      extracting = true;
      extractProgress = 0.02;
      extractStage = "Selecting nodes";
      hasSelection = false;
      spotlight = null;
    }

    const t0 = performance.now();
    graphClient
      .extractVisualSubgraph(
        {
          maxDistance: maxDist,
          nodeLimit: limit,
          focusPubKey: untrack(() => selectedPubKey) || root,
        },
        (stage, progress) => {
          if (cancelled || myRunId !== runId || !extracting) return;
          const mapped = progress * 0.4;
          if (mapped > extractProgress) extractProgress = mapped;
          if (stage) extractStage = stage;
        }
      )
      .then((payload) => {
        if (cancelled || myRunId !== runId) return;
        const extractMs = +(performance.now() - t0).toFixed(1);
        renderedScope = scope;
        graphData = payload;
        if (payload.pubKeyToIndex) {
          pubKeyIndexMap = payload.pubKeyToIndex;
        } else {
          const pkMap = new Map<string, number>();
          for (let i = 0; i < payload.pubKeys.length; i++) {
            pkMap.set(payload.pubKeys[i], i);
          }
          payload.pubKeyToIndex = pkMap;
          pubKeyIndexMap = pkMap;
        }
        graphDataRevision++;
        liveStream?.setGraphIndex(payload.pubKeys, payload.overmutedPubKeys, pubKeyIndexMap);
        meta = {
          nodeCount: payload.nodeCount,
          pairCount: payload.topology.edgeFlags.length,
          userCountByDistance: payload.userCountByDistance,
          extractMs,
        };

        const curIs3D = untrack(() => is3D);
        // Transfer directly to the layout worker. The renderer only retains the sparse line layer.
        const topology = payload.topology;
        const topologyBuffers = [topology.edges.buffer, topology.edgeFlags.buffer];
        const patchPlan =
          canTryPatch && renderer?.hasReadyLayout()
            ? (renderer.patchGraph(payload) ?? null)
            : null;
        if (patchPlan) {
          extracting = false;
          const distancesCopy = payload.distances.slice();
          const followersCopy = payload.followerCounts.slice();
          const edgesCopy = payload.edges.slice();
          const flagsCopy = payload.edgeFlags.slice();
          const seedPosCopy = patchPlan.seedPositions.slice();
          const clusterIdsCopy = patchPlan.clusterIds.slice();
          const clusterSizesCopy = patchPlan.clusterSizes.slice();
          const pinnedCopy = patchPlan.pinnedMask.slice();
          const subIds = patchPlan.subClusterIds;

          layoutWorker?.postMessage(
            {
              type: "patch",
              runId: myRunId,
              nodeCount: payload.nodeCount,
              rootIndex: payload.rootIndex,
              is3D: curIs3D,
              distances: distancesCopy,
              followerCounts: followersCopy,
              topology,
              edges: edgesCopy,
              edgeFlags: flagsCopy,
              seedPositions: seedPosCopy,
              clusterIds: clusterIdsCopy,
              clusterCount: patchPlan.clusterCount,
              clusterSizes: clusterSizesCopy,
              subClusterIds: subIds,
              pinnedMask: pinnedCopy,
              hasChanges: patchPlan.hasChanges,
            },
            [
              distancesCopy.buffer,
              followersCopy.buffer,
              ...topologyBuffers,
              edgesCopy.buffer,
              flagsCopy.buffer,
              seedPosCopy.buffer,
              clusterIdsCopy.buffer,
              clusterSizesCopy.buffer,
              subIds.buffer,
              pinnedCopy.buffer,
            ]
          );
          return;
        }

        hasSelection = false;
        spotlight = null;
        renderer?.clearLiveEffects();
        renderer?.setGraph(payload);
        const curSel = untrack(() => selectedPubKey);
        if (curSel) {
          renderer?.setSelectedPubKey(curSel, false);
        }

        const distancesCopy = payload.distances.slice();
        const followersCopy = payload.followerCounts.slice();
        const edgesCopy = payload.edges.slice();
        const flagsCopy = payload.edgeFlags.slice();

        if (layoutWorker) {
          extracting = true;
          if (extractProgress < 0.4) extractProgress = 0.4;
          extractStage = "Finding communities";
          layoutWorker.postMessage(
            {
              type: "start",
              runId: myRunId,
              nodeCount: payload.nodeCount,
              rootIndex: payload.rootIndex,
              is3D: curIs3D,
              distances: distancesCopy,
              followerCounts: followersCopy,
              topology,
              edges: edgesCopy,
              edgeFlags: flagsCopy,
            },
            [...topologyBuffers, distancesCopy.buffer, followersCopy.buffer, edgesCopy.buffer, flagsCopy.buffer]
          );
        } else {
          extracting = false;
          extractProgress = 1;
          extractStage = "";
        }
      })
      .catch((err) => {
        if (!cancelled) {
          console.error("Failed to extract visual subgraph:", err);
          extracting = false;
          extractProgress = 0;
          extractStage = "";
        }
      });

    return () => {
      cancelled = true;
    };
  });

  const liveActive = $derived(liveEnabled);
  const liveConnected = $derived(
    liveActive && ((liveStats?.connectedRelays ?? 0) > 0 || (liveStats?.peerCount ?? 0) > 0)
  );
  const isEmptyGraph = $derived(ready && !extracting && meta.nodeCount <= 1);
  const liveCardExpanded = $derived(liveFeedOpen && !spotlight && !isEmptyGraph);

  $effect(() => {
    onLiveCardExpandedChange?.(liveCardExpanded);
  });

  const hideOnMobileSheet = $derived(mobileSheetState !== "closed" ? "hidden md:flex" : "flex");

  const availableDegrees = $derived.by(() => {
    const maxObserved = Math.min(
      MAX_FINITE_GRAPH_DISTANCE,
      Math.max(4, meta.userCountByDistance.length - 1)
    );
    const out: number[] = [];
    for (let d = 1; d <= maxObserved; d++) {
      if (meta.userCountByDistance.length <= 1 || (meta.userCountByDistance[d] ?? 0) > 0) {
        out.push(d);
      }
    }
    return out.length > 0 ? out : [1, 2, 3, 4];
  });

  const effectiveDegree = $derived(
    showDistance === INFINITE_DEGREE || availableDegrees.includes(showDistance)
      ? showDistance
      : availableDegrees[availableDegrees.length - 1]
  );

  const totalReachableCount = $derived(
    meta.userCountByDistance.reduce((sum, count, idx) => (idx >= 1 ? sum + (count ?? 0) : sum), 0)
  );

  const degreeOptions = $derived([
    ...availableDegrees.map((d) => ({
      value: d,
      label: `${d}°`,
      meta: meta.userCountByDistance[d] ? formatCompact(meta.userCountByDistance[d]) : undefined,
    })),
    {
      value: INFINITE_DEGREE,
      label: "∞",
      meta: totalReachableCount > 0 ? formatCompact(totalReachableCount) : undefined,
    },
  ]);

  const nodeLimitOptions = GRAPH_NODE_LIMIT_OPTIONS.map((opt) => ({
    value: opt,
    label:
      opt === INFINITE_GRAPH_NODE_LIMIT
        ? "∞"
        : opt >= 1_000_000 && opt % 1_000_000 === 0
          ? `${opt / 1_000_000}M`
          : opt >= 1_000 && opt % 1_000 === 0
            ? `${opt / 1_000}k`
            : formatCompact(opt),
  }));

  function setShowDistance(next: number) {
    settingsStore.update({ graphMaxDistance: next });
  }
  function handleNodeLimitChange(nextLimit: number) {
    settingsStore.update({ graphNodeLimit: nextLimit });
  }
  function setColorMode(next: GraphColorMode) {
    settingsStore.update({ graphColorMode: next });
  }
  function handleLabelModeChange(nextMode: GraphLabelMode) {
    settingsStore.update({ graphLabelMode: nextMode });
  }
  function toggleIs3D() {
    settingsStore.update({ graphIs3D: !settingsStore.getState().graphIs3D });
  }
  function toggleLiveEnabled() {
    const next = !settingsStore.getState().liveEnabled;
    if (next) liveOpenedAt = Date.now();
    settingsStore.update({ liveEnabled: next });
  }
  function toggleLiveFeedOpen() {
    if (isMobileViewport) {
      if (!mobileLiveOpen) liveOpenedAt = Date.now();
      mobileLiveOpen = !mobileLiveOpen;
      return;
    }
    const cur = settingsStore.getState().liveFeedOpen ?? true;
    if (!cur) liveOpenedAt = Date.now();
    settingsStore.update({ liveFeedOpen: !cur });
  }
  function handleVirtualFlightInput(forward: number, right: number, up: number) {
    renderer?.setVirtualMoveInput(forward, right, up);
  }

  function handleSelectWhisperUser(pubKey: string, fallbackIdx: number) {
    const pk = pubKey.toLowerCase();
    lastGraphClickPubKey = pk;
    renderer?.setSelectedPubKey(pk);
    const currentIdx = graphData?.pubKeys.indexOf(pk) ?? fallbackIdx;
    if (currentIdx >= 0) {
      renderer?.triggerTwinkle(currentIdx, [0.95, 0.98, 1.0], 1.0);
    }
    onSelectUser(pk);
  }

  function handleFocusWhisperPost(item: LiveWhisperItem) {
    const previewEvent = item.preview?.event;
    const targetPubKey = (
      previewEvent?.pubkey ??
      (item.category === "reaction" || item.category === "repost" || item.category === "zap"
        ? item.preview?.targetPubKey ?? item.dstPubKey ?? item.srcPubKey
        : item.srcPubKey)
    ).toLowerCase();
    const fallbackIdx =
      targetPubKey === item.dstPubKey?.toLowerCase() ? (item.dstIdx ?? -1) : item.srcIdx;

    lastGraphClickPubKey = targetPubKey;
    renderer?.setSelectedPubKey(targetPubKey);
    const currentIdx = graphData?.pubKeys.indexOf(targetPubKey) ?? fallbackIdx;
    if (currentIdx >= 0) {
      renderer?.triggerTwinkle(currentIdx, [0.95, 0.98, 1.0], 1.0);
    }

    if (onFocusLivePost) {
      onFocusLivePost({
        pubKey: targetPubKey,
        eventId: previewEvent?.id ?? item.preview?.eventId,
        event: previewEvent,
      });
    } else {
      onSelectUser(targetPubKey);
    }
  }

  function flushPendingLive() {
    const queued = pendingLive;
    if (queued.length === 0) return;
    pendingLive = [];
    liveUnreadCount = 0;
    const cutoff = Date.now();
    liveOpenedAt = cutoff;
    const stamped = queued.map((item, idx) =>
      idx === queued.length - 1 ? { ...item, ts: cutoff + 1 } : { ...item, ts: cutoff - 1 }
    );
    liveFeed = [...liveFeed, ...stamped].slice(-LIVE_WHISPER_MAX);
  }

  function scrollLiveToBottom() {
    const el = liveScrollEl;
    if (el && Math.abs(el.scrollTop) > 1) {
      liveProgrammaticScrollUntil = Date.now() + 800;
    }
    liveStickToBottom = true;
    livePinned = true;
    liveUnreadCount = 0;
    flushPendingLive();
    el?.scrollTo({ top: 0, behavior: "smooth" });
  }

  function handleFeedScroll() {
    const el = liveScrollEl;
    if (!el) return;
    const atBottom = Math.abs(el.scrollTop) <= 18;
    if (atBottom) {
      liveProgrammaticScrollUntil = 0;
    } else if (Date.now() < liveProgrammaticScrollUntil) {
      return;
    }
    liveStickToBottom = atBottom;
    livePinned = atBottom;
    if (atBottom) {
      if (pendingLive.length > 0) {
        flushPendingLive();
      } else {
        liveUnreadCount = 0;
      }
    }
  }

  function handleSubmitLiveNote(e: SubmitEvent) {
    e.preventDefault();
    if (!liveComposerUser || !onPostLiveNote) return;
    const text = liveNoteDraft.trim();
    if (!text) return;

    liveNoteDraft = "";
    livePostError = null;

    const pk = liveComposerUser.pubKey.toLowerCase();
    const d = graphData;
    const srcIdx = d ? d.pubKeys.indexOf(pk) : -1;
    const srcName = (srcIdx >= 0 && d ? d.names[srcIdx] : "") || liveComposerUser.name || "";
    const srcNip05 = srcIdx >= 0 && d ? d.nip05s[srcIdx] || undefined : undefined;
    const srcPicture = srcIdx >= 0 && d ? (d.pictures[srcIdx] ?? null) : null;
    const srcDistance =
      srcIdx >= 0 && d ? (d.distances[srcIdx] ?? 1000) : pk === rootPubKey.toLowerCase() ? 0 : 1000;
    const srcMutual = srcIdx >= 0 && d ? (d.mutualFriendCounts[srcIdx] ?? 0) : 0;

    if (srcIdx >= 0) {
      renderer?.triggerTwinkle(srcIdx, [0.3, 0.94, 1.0], 1.25);
    }

    const id = ++liveFeedSeq;
    const now = Date.now();
    liveWhisperThrottle.recordAccepted(pk, now);
    if (liveScrollEl && Math.abs(liveScrollEl.scrollTop) > 1) {
      liveProgrammaticScrollUntil = now + 800;
    }
    liveStickToBottom = true;
    livePinned = true;
    liveUnreadCount = 0;
    const queued = pendingLive;
    pendingLive = [];
    const stampedQueued = queued.map((item) => ({ ...item, ts: Math.min(item.ts, liveOpenedAt - 1) }));
    liveFeed = [
      ...liveFeed,
      ...stampedQueued,
      {
        id,
        ts: now,
        category: "note" as const,
        preview: { kind: 1, icon: "note" as const, text },
        srcIdx,
        srcPubKey: pk,
        srcName,
        srcNip05,
        srcPicture,
        srcDistance,
        srcMutual,
      },
    ].slice(-LIVE_WHISPER_MAX);
    liveScrollEl?.scrollTo({ top: 0, behavior: "smooth" });

    void onPostLiveNote(text)
      .then((res) => {
        if (!res) return;
        liveFeed = liveFeed.map((item) =>
          item.id === id
            ? {
                ...item,
                preview: {
                  ...item.preview,
                  kind: res.event.kind,
                  icon: "note" as const,
                  text,
                  irisUrl: res.irisUrl,
                  eventId: res.eventId,
                  event: res.event,
                },
              }
            : item
        );
      })
      .catch((err) => {
        liveFeed = liveFeed.filter((item) => item.id !== id);
        if (!liveNoteDraft) liveNoteDraft = text;
        livePostError = err instanceof Error ? err.message : "Could not sign message.";
      });
  }

  function resolveClusterUsers(clusterId: number, limit = 8): ClusterUserPreview[] {
    void graphDataRevision;
    const d = graphData;
    const r = renderer;
    if (!d || !r) return [];
    const topic = clusterTopicLabelsMap.get(clusterId);
    const info = r.getClusterInfoById(clusterId);
    const out: ClusterUserPreview[] = [];
    const seen = new Set<string>();
    const pushByIndex = (idx: number) => {
      if (idx < 0 || idx >= d.nodeCount || out.length >= limit) return;
      const pk = d.pubKeys[idx]?.toLowerCase();
      if (!pk || seen.has(pk)) return;
      seen.add(pk);
      out.push({
        pubKey: pk,
        name: d.names[idx] ?? "",
        nip05: d.nip05s[idx] ?? "",
        picture: d.pictures[idx],
        distance: d.distances[idx] ?? 1000,
      });
    };
    if (topic?.coreAuthors) {
      for (const pk of topic.coreAuthors) {
        const idx = pubKeyIndexMap.get(pk.toLowerCase());
        if (idx !== undefined) pushByIndex(idx);
      }
    }
    if (info?.representativeIndices) {
      for (const idx of info.representativeIndices) {
        pushByIndex(idx);
      }
    }
    return out;
  }

  function resolveClusterTitle(clusterId: number): string {
    return (
      clusterTopicLabelsMap.get(clusterId)?.label ||
      clusterSummaryById.get(clusterId)?.label ||
      `Cluster ${clusterId + 1}`
    );
  }

  function parentLabel(summary: ClusterSummary | undefined): string | undefined {
    const id = summary?.parentId;
    if (id === undefined) return;
    return resolveClusterTitle(id);
  }

  const hoveredBridgePreview = $derived.by(() => {
    void clustersRevision;
    void bridgesRevision;
    const hb = hoveredBridge;
    if (!hb || isTouchDevice) return null;
    const { link, anchorX, anchorY } = hb;
    const curCid = activeClusterId;
    const leftId = curCid !== null && (link.a === curCid || link.b === curCid) ? curCid : link.a;
    const rightId = leftId === link.a ? link.b : link.a;
    const summaryA = clusterSummaryById.get(leftId);
    const summaryB = clusterSummaryById.get(rightId);
    const w = typeof window !== "undefined" ? window.innerWidth : 1200;
    const h = typeof window !== "undefined" ? window.innerHeight : 800;
    const cardW = 248;
    const left = Math.max(12, Math.min(w - cardW - 12, anchorX - cardW * 0.5));
    const showAbove = anchorY > 150 && (anchorY + 104 > h || anchorY > h * 0.55);
    const top = showAbove ? Math.max(72, anchorY - 14) : Math.min(h - 96, anchorY + 16);
    return {
      titleA: resolveClusterTitle(leftId),
      titleB: resolveClusterTitle(rightId),
      colorA: summaryA?.colorCss ?? "#a78bfa",
      colorB: summaryB?.colorCss ?? "#38bdf8",
      pairs: link.pairs,
      mutual: link.mutual,
      left,
      top,
      showAbove,
    };
  });

  const hoveredClusterPreview = $derived.by(() => {
    const hc = hoveredCluster;
    if (!hc || isTouchDevice || activeClusterId === hc.id) return null;
    const topic = clusterTopicLabelsMap.get(hc.id);
    const summary = clusterSummaryById.get(hc.id);
    if (!topic && !summary) return null;
    const users = resolveClusterUsers(hc.id, 4);
    const w = typeof window !== "undefined" ? window.innerWidth : 1200;
    const h = typeof window !== "undefined" ? window.innerHeight : 800;
    const cardW = 264;
    const left = Math.max(12, Math.min(w - cardW - 12, hc.anchorX - cardW * 0.5));
    const showAbove = hc.anchorY + hc.anchorH + 175 > h;
    // Anchor flush against the cluster pill; outer wrapper padding creates an invisible zero-gap hover bridge.
    const top = showAbove
      ? Math.max(68, hc.anchorY)
      : Math.min(h - 168, hc.anchorY + hc.anchorH);
    return {
      id: hc.id,
      title: topic?.label || summary?.label || `Cluster ${hc.id + 1}`,
      size: summary?.size ?? 0,
      parentLabel: parentLabel(summary),
      colorCss: summary?.colorCss ?? "#a78bfa",
      topic,
      users,
      left,
      top,
      showAbove,
    };
  });

  // Keep cluster feed authors & author hints decoupled from async topic label updates
  // so ClusterCard's feed starts loading immediately and never resets when labels settle.
  const activeClusterFeedSource = $derived.by<{
    cid: number;
    feedAuthors: string[];
    authorHints: Map<string, PostAuthorMeta>;
  } | null>(() => {
    void graphDataRevision;
    void clustersRevision;
    const cid = activeClusterId;
    const r = renderer;
    const d = graphData;
    if (cid === null || !r) return null;
    const feedAuthors = r.getClusterFeedAuthors(cid, MAX_FEED_AUTHORS_PER_REQ);
    const authorHints = new Map<string, PostAuthorMeta>();
    if (d) {
      for (let i = 0; i < feedAuthors.length; i++) {
        const pk = feedAuthors[i]!;
        const idx = pubKeyIndexMap.get(pk);
        if (idx === undefined) continue;
        authorHints.set(pk, {
          name: d.names[idx] ?? "",
          nip05: d.nip05s[idx] || undefined,
          picture: d.pictures[idx],
          distance: d.distances[idx] ?? 1000,
          mutualCount: d.mutualFriendCounts[idx] ?? 0,
        });
      }
    }
    return { cid, feedAuthors, authorHints };
  });

  const activeClusterCardSummary = $derived.by<ClusterCardSummary | null>(() => {
    void graphDataRevision;
    void clustersRevision;
    void bridgesRevision;
    const cid = activeClusterId;
    if (cid === null) return null;
    const topic = clusterTopicLabelsMap.get(cid);
    const summary = clusterSummaryById.get(cid);
    if (!topic && !summary) return null;
    const feedSource = activeClusterFeedSource?.cid === cid ? activeClusterFeedSource : null;
    const r = renderer;
    const peopleRevision = `${graphDataRevision}:${clustersRevision}`;
    const rawLinks = r ? r.getBridgesForCluster(cid) : [];
    const connections: ClusterConnectionPreview[] = rawLinks.map((link) => {
      const otherId = link.a === cid ? link.b : link.a;
      const otherSummary = clusterSummaryById.get(otherId);
      return {
        otherId,
        title: resolveClusterTitle(otherId),
        colorCss: otherSummary?.colorCss ?? "#38bdf8",
        pairs: link.pairs,
        mutual: link.mutual,
      };
    });
    return {
      id: cid,
      title: resolveClusterTitle(cid),
      size: summary?.size ?? 0,
      parentLabel: parentLabel(summary),
      colorCss: summary?.colorCss ?? "#a78bfa",
      topic,
      users: resolveClusterUsers(cid, 12),
      connections,
      peopleRevision,
      getPeoplePage: r
        ? (offset: number, limit: number, shuffleSeed = 0) =>
            r.getClusterPeoplePage(cid, offset, limit, shuffleSeed)
        : undefined,
      feedAuthors: feedSource?.feedAuthors ?? [],
      authorHints: feedSource?.authorHints,
    };
  });

  const activeBridgeCardSummary = $derived.by<BridgeCardSummary | null>(() => {
    void graphDataRevision;
    void clustersRevision;
    void bridgesRevision;
    const b = activeBridge;
    if (!b) return null;
    const r = renderer;
    const d = graphData;
    const summaryA = clusterSummaryById.get(b.a);
    const summaryB = clusterSummaryById.get(b.b);
    const link = r ? r.getBridgeBetween(b.a, b.b) : null;
    const key = `${Math.min(b.a, b.b)}:${Math.max(b.a, b.b)}`;
    const pairsState = bridgePairsState && bridgePairsState.key === key ? bridgePairsState : null;

    const rows: BridgePairRow[] = [];
    let countedMutual = 0;
    let countedAToB = 0;
    let countedBToA = 0;
    if (d && pairsState && !pairsState.loading) {
      const swapFromWorker = pairsState.a === b.b && pairsState.b === b.a;
      const pairCount = pairsState.dirs.length;
      const toRef = (idx: number): BridgeAccountRef | null => {
        if (idx < 0 || idx >= d.nodeCount) return null;
        const pk = d.pubKeys[idx]?.toLowerCase();
        if (!pk) return null;
        return {
          pubKey: pk,
          name: d.names[idx] ?? "",
          nip05: d.nip05s[idx] || undefined,
          picture: d.pictures[idx] ?? null,
          distance: d.distances[idx] ?? 1000,
        };
      };
      for (let i = 0; i < pairCount; i++) {
        const rawLeft = pairsState.pairs[i * 2];
        const rawRight = pairsState.pairs[i * 2 + 1];
        const rawDir = pairsState.dirs[i] as 1 | 2 | 3;
        const left = toRef(swapFromWorker ? rawRight : rawLeft);
        const right = toRef(swapFromWorker ? rawLeft : rawRight);
        if (!left || !right) continue;
        const dir: 1 | 2 | 3 =
          rawDir === 1 ? 1 : swapFromWorker ? (rawDir === 2 ? 3 : 2) : rawDir;
        if (dir === 1) countedMutual++;
        else if (dir === 2) countedAToB++;
        else countedBToA++;
        rows.push({ left, right, dir });
      }
    }

    const pairs = link ? link.pairs : (pairsState?.total ?? 0);
    const mutual = link ? link.mutual : countedMutual;
    const aToB = link ? (link.a === b.a ? link.aToB : link.bToA) : countedAToB;
    const bToA = link ? (link.a === b.a ? link.bToA : link.aToB) : countedBToA;

    return {
      clusterA: {
        id: b.a,
        title: resolveClusterTitle(b.a),
        size: summaryA?.size ?? 0,
        colorCss: summaryA?.colorCss ?? "#a78bfa",
      },
      clusterB: {
        id: b.b,
        title: resolveClusterTitle(b.b),
        size: summaryB?.size ?? 0,
        colorCss: summaryB?.colorCss ?? "#38bdf8",
      },
      pairs,
      mutual,
      aToB,
      bToA,
      rows,
      loading: pairsState ? pairsState.loading : true,
    };
  });

  const topicViewSummary = $derived.by<TopicViewSummary | null>(() => {
    void graphDataRevision;
    void clustersRevision;
    const tag = activeTopicTag;
    const state = topicSearch;
    const d = graphData;
    const r = renderer;
    if (!tag) return null;

    const clusterCounts = new Map<number, number>();
    const authors: TopicViewAuthor[] = [];
    const authorHints = new Map<string, PostAuthorMeta>();

    if (state && d) {
      for (let i = 0; i < state.authors.length; i++) {
        const m = state.authors[i]!;
        const cid = r ? r.getClusterIdForNode(m.nodeIdx) : -1;
        if (cid >= 0) {
          clusterCounts.set(cid, (clusterCounts.get(cid) ?? 0) + 1);
        }
        const pk = m.pubKey.toLowerCase();
        const name = d.names[m.nodeIdx] ?? "";
        const nip05 = d.nip05s[m.nodeIdx] ?? "";
        const picture = d.pictures[m.nodeIdx];
        const distance = d.distances[m.nodeIdx] ?? 1000;
        const mutualCount = d.mutualFriendCounts[m.nodeIdx] ?? 0;
        const followerCount = d.followerCounts[m.nodeIdx] ?? 0;
        authors.push({
          pubKey: pk,
          nodeIdx: m.nodeIdx,
          name,
          nip05,
          picture,
          distance,
          mutualCount,
          followerCount,
          snippet: stripSnippetUrls(m.post.content),
          createdAt: m.post.created_at,
          eventId: m.post.id,
        });
        authorHints.set(pk, {
          name,
          nip05: nip05 || undefined,
          picture,
          distance,
          mutualCount,
        });
      }
    }

    const topClusters = Array.from(clusterCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([cid, count]) => {
        const topic = clusterTopicLabelsMap.get(cid);
        const summary = clusterSummaryById.get(cid);
        return {
          id: cid,
          count,
          label: topic?.label || summary?.label || `Cluster ${cid + 1}`,
          colorCss: summary?.colorCss ?? "#a78bfa",
        };
      });

    return {
      tag,
      loading: state?.loading ?? true,
      totalAuthors: state?.authors.length ?? 0,
      topClusters,
      authors,
      authorHints,
    };
  });

  $effect(() => {
    onTopicSummaryChange?.(topicViewSummary);
  });

  $effect(() => {
    onClusterSummaryChange?.(activeClusterCardSummary);
  });

  $effect(() => {
    onBridgeSummaryChange?.(activeBridgeCardSummary);
  });

  // Expose a synchronous pubkey -> cluster badge lookup for ProfileCard, refreshing whenever
  // graph membership, cluster boundaries, or live topic labels update.
  $effect(() => {
    void graphDataRevision;
    void clustersRevision;
    const labelsMap = clusterTopicLabelsMap;
    const pkMap = pubKeyIndexMap;
    const r = renderer;
    onClusterLookupChange?.((pubKey: string): ProfileClusterBadge | null => {
      if (!r || !pubKey) return null;
      const idx = pkMap.get(pubKey.toLowerCase());
      if (idx === undefined) return null;
      const cid = r.getClusterIdForNode(idx);
      if (cid < 0) return null;
      const info = r.getClusterInfoById(cid);
      if (!info) return null;
      const topic = labelsMap.get(cid);
      const label = topic?.label || info.label;
      if (!label) return null;
      return { id: cid, label, colorCss: info.colorCss };
    });
  });
</script>

<div class="relative h-full w-full overflow-hidden bg-[#090b13] text-slate-100 select-none">
  <!-- Full-viewport interactive WebGL + Canvas2D overlay -->
  <div bind:this={containerEl} class="absolute inset-0 isolate [contain:strict]">
    <canvas bind:this={glCanvasEl} class="absolute inset-0 block w-full h-full"></canvas>
    <canvas bind:this={labelCanvasEl} class="absolute inset-0 block w-full h-full touch-none"></canvas>
  </div>

  <!-- Floating Google-Maps / Iris-Maps style Top Bar (1-row desktop, 2-row mobile) -->
  <div class="pointer-events-none absolute top-0 inset-x-0 z-40 pt-[max(0.65rem,env(safe-area-inset-top))] md:pt-3.5 px-3 md:px-4 [contain:layout_style] will-change-transform [transform:translateZ(0)]">
    <div class="flex flex-wrap md:flex-nowrap items-center gap-x-2 gap-y-2 md:gap-2.5">
      <div class="order-1 flex-1 min-w-0 md:flex-none md:w-[320px] xl:w-[348px] md:shrink-0">
        {@render headerLeft?.()}
      </div>
      <div class="order-2 md:order-3 shrink-0 flex items-center gap-1.5">
        {@render headerRight?.()}
      </div>
      <div class="hscroll-wrap relative order-3 md:order-2 basis-full md:basis-auto md:flex-1 min-w-0 pointer-events-auto [contain:layout_style]">
        <div
          bind:this={chipsScrollEl}
          use:horizontalWheelScroll={{ active: true, fadePx: 28 }}
          data-testid="graph-control-chips"
          class="flex items-center gap-1.5 overflow-x-auto overscroll-x-contain no-scrollbar py-0.5"
        >
        <GlassSelect
          ariaLabel="Follow distance limit"
          label="Distance"
          title="Maximum follow distance from current root"
          value={effectiveDegree}
          options={degreeOptions}
          onChange={setShowDistance}
          minMenuWidth={128}
        />

        <GlassSelect
          ariaLabel="Node render limit"
          label="Users"
          title="Maximum visible users"
          value={nodeLimit}
          options={nodeLimitOptions}
          onChange={handleNodeLimitChange}
          minMenuWidth={108}
        />

        <GlassSelect
          ariaLabel="Color mode"
          label="Color"
          title="Node coloring mode"
          value={colorMode}
          options={COLOR_MODE_OPTIONS}
          onChange={setColorMode}
          minMenuWidth={124}
        />

        <GlassSelect
          ariaLabel="Cluster labels"
          label="Labels"
          title="Show cluster topics or top representative users"
          value={labelMode}
          options={LABEL_MODE_OPTIONS}
          onChange={handleLabelModeChange}
          minMenuWidth={128}
        />

        <GlassCheckboxChip
          label="3D"
          checked={is3D}
          onToggle={toggleIs3D}
          title={is3D
            ? "Switch to 2D map view (pan & zoom to cursor)"
            : flyMode3D
              ? "Switch to 3D fly view (WASD fly, FPS mouse look)"
              : "Switch to 3D orbit view (drag rotate, pinch/scroll zoom, 2-finger/Shift-drag pan)"}
        />
        </div>
        <HorizontalScrollArrows target={chipsScrollEl} />
      </div>
    </div>
  </div>

  <!-- Desktop hover preview tooltip for cluster topic pills (zero-gap hover bridge, clickable topics & card) -->
  {#if hoveredClusterPreview}
    <div
      role="tooltip"
      data-testid="cluster-hover-preview"
      onpointerenter={() => {
        hoverCardPointerInside = true;
        cancelClusterHoverHide();
      }}
      onpointerleave={() => {
        hoverCardPointerInside = false;
        scheduleClusterHoverHide(140);
      }}
      class={`pointer-events-auto fixed z-40 w-[264px] ${hoveredClusterPreview.showAbove ? "pb-2" : "pt-2"}`}
      style:left={`${hoveredClusterPreview.left}px`}
      style:top={`${hoveredClusterPreview.top}px`}
      style:transform={hoveredClusterPreview.showAbove ? "translateY(-100%)" : undefined}
    >
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div
        onclick={() => {
          const cid = hoveredClusterPreview.id;
          dismissClusterHover();
          renderer?.focusCluster(cid);
          onSelectCluster?.(cid);
        }}
        class="rounded-2xl border glass-popover p-3 text-xs text-slate-100 shadow-2xl cursor-pointer hover:border-white/25 transition-colors"
      >
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <span
              class="w-2.5 h-2.5 rounded-full shrink-0"
              style:background-color={hoveredClusterPreview.colorCss}
            ></span>
            <span class="font-semibold text-white truncate">{hoveredClusterPreview.title}</span>
          </div>
          {#if hoveredClusterPreview.size > 0}
            <span class="text-[11px] text-slate-400 tabular-nums shrink-0">
              {formatCompact(hoveredClusterPreview.size)}
            </span>
          {/if}
        </div>

        {#if hoveredClusterPreview.parentLabel}
          <div class="mt-1 truncate text-[11px] text-slate-300">Subgroup of {hoveredClusterPreview.parentLabel}</div>
        {/if}
        {#if hoveredClusterPreview.topic?.languageBreakdown?.length}
          <div class="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-300">
            {#each hoveredClusterPreview.topic.languageBreakdown.slice(0, 3) as lang}
              <span class="px-1.5 py-0.5 rounded-md bg-white/5 border border-white/10">
                {lang.name} {Math.round(lang.share * 100)}%
              </span>
            {/each}
          </div>
        {/if}

        {#if hoveredClusterPreview.topic?.topTerms?.length}
          <div class="mt-2 flex flex-wrap gap-1">
            {#each hoveredClusterPreview.topic.topTerms.slice(0, 6) as term}
              <button
                type="button"
                data-testid="cluster-hover-topic-btn"
                onclick={(e) => {
                  e.stopPropagation();
                  dismissClusterHover();
                  openTopicView(term.searchTag);
                }}
                class="px-2 py-0.5 rounded-full bg-violet-500/15 hover:bg-amber-400/20 border border-violet-300/25 hover:border-amber-300/60 text-[11px] text-violet-100 hover:text-amber-100 transition-colors cursor-pointer"
                title={`Highlight #${term.searchTag} authors across the graph`}
              >
                #{term.searchTag.toLowerCase()}
              </button>
            {/each}
          </div>
        {/if}

        {#if hoveredClusterPreview.users.length > 0}
          <div class="mt-2 text-[11px] text-slate-400 truncate">
            {hoveredClusterPreview.users.map((u) => u.name || u.pubKey.slice(0, 8)).join(" · ")}
          </div>
        {/if}
        <div class="mt-1.5 text-[10px] text-slate-400/80">Click to explore cluster & topics</div>
      </div>
    </div>
  {/if}

  <!-- Lightweight non-blocking hover preview for active cluster connection arcs -->
  {#if hoveredBridgePreview}
    <div
      role="tooltip"
      data-testid="bridge-hover-preview"
      class="pointer-events-none fixed z-40 w-[248px] rounded-2xl border glass-popover px-3 py-2.5 text-xs text-slate-100 shadow-2xl"
      style:left={`${hoveredBridgePreview.left}px`}
      style:top={`${hoveredBridgePreview.top}px`}
      style:transform={hoveredBridgePreview.showAbove ? "translateY(-100%)" : undefined}
    >
      <div class="flex items-center gap-1.5 min-w-0 font-semibold text-white">
        <span
          class="w-2 h-2 rounded-full shrink-0"
          style:background-color={hoveredBridgePreview.colorA}
        ></span>
        <span class="truncate">{hoveredBridgePreview.titleA}</span>
        <span class="text-slate-400 shrink-0">↔</span>
        <span
          class="w-2 h-2 rounded-full shrink-0"
          style:background-color={hoveredBridgePreview.colorB}
        ></span>
        <span class="truncate">{hoveredBridgePreview.titleB}</span>
      </div>
      <div class="mt-1 flex items-center justify-between gap-2 text-[11px] text-slate-300 tabular-nums">
        <span>
          {hoveredBridgePreview.pairs.toLocaleString()} links
          {#if hoveredBridgePreview.mutual > 0}
            · {hoveredBridgePreview.mutual.toLocaleString()} mutual
          {/if}
        </span>
        <span class="text-[10px] text-slate-400 shrink-0">Click to open</span>
      </div>
    </div>
  {/if}

  <!-- Loading / subgraph building indicator -->
  {#if !ready || extracting}
    {@const pct = Math.min(100, Math.max(0, Math.round(extractProgress * 100)))}
    <div class="absolute inset-0 z-20 flex items-center justify-center bg-[#090b13]/55 pointer-events-none">
      {#if !ready}
        <div class="flex items-center gap-2 px-3.5 py-2 rounded-full border glass-popover text-xs text-slate-200">
          <span class="loading loading-spinner loading-xs text-violet-400"></span>
          <span>Loading graph…</span>
        </div>
      {:else}
        <div
          class="flex flex-col gap-1.5 px-4 py-2.5 rounded-2xl border glass-popover text-xs text-slate-200 min-w-[210px]"
          role="progressbar"
          aria-label="Building subgraph"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
        >
          <div class="flex items-center justify-between gap-3">
            <div class="flex items-center gap-2">
              <span class="loading loading-spinner loading-xs text-violet-400"></span>
              <span>Building subgraph…</span>
            </div>
            <span class="text-slate-400 tabular-nums font-medium">{pct}%</span>
          </div>
          <div class="h-1 w-full rounded-full bg-slate-800/90 overflow-hidden">
            <div
              class="h-full rounded-full bg-violet-400 transition-[width] duration-100"
              style:width={`${Math.max(4, pct)}%`}
            ></div>
          </div>
          {#if extractStage}
            <div class="text-[11px] text-slate-400 truncate">{extractStage}</div>
          {/if}
        </div>
      {/if}
    </div>
  {/if}

  <!-- Empty-graph recovery -->
  {#if isEmptyGraph}
    <div class="absolute inset-0 z-20 flex items-center justify-center bg-[#090b13]/75 p-4">
      <div class="max-w-sm rounded-2xl border glass-popover p-5 text-center flex flex-col items-center gap-3">
        <div class="text-sm font-semibold text-white">No follows found for this perspective</div>
        <p class="text-xs text-slate-400 leading-relaxed">
          This user follows 0 known accounts in the loaded snapshot. Switch back to the default
          graph perspective or search for another user above.
        </p>
        {#if !isDefaultRoot}
          <button
            type="button"
            onclick={onResetToDefault}
            class="px-4 py-2 rounded-full glass-btn-primary text-xs font-semibold cursor-pointer"
          >
            Reset to default graph
          </button>
        {/if}
      </div>
    </div>
  {/if}

  <!-- Collapsible bottom-left Live activity card -->
  {#if !spotlight && !isEmptyGraph}
    <LiveWhisperPanel
      {hideOnMobileSheet}
      {liveEnabled}
      {liveActive}
      {liveConnected}
      {liveFeedOpen}
      {liveFeed}
      {liveOpenedAt}
      {livePinned}
      {liveUnreadCount}
      {primaryCurrency}
      exchangeRates={$exchangeRateState}
      {liveComposerUser}
      canComposeNote={Boolean(onPostLiveNote)}
      {liveNoteDraft}
      {livePostError}
      onScrollEl={(el) => {
        liveScrollEl = el;
      }}
      onToggleLiveEnabled={toggleLiveEnabled}
      onToggleLiveFeedOpen={toggleLiveFeedOpen}
      onFeedWheelOrPointerDown={() => {
        liveProgrammaticScrollUntil = 0;
      }}
      onFeedScroll={handleFeedScroll}
      onScrollToBottom={scrollLiveToBottom}
      onSelectWhisperUser={handleSelectWhisperUser}
      onFocusWhisperPost={handleFocusWhisperPost}
      onNoteDraftChange={(val) => {
        liveNoteDraft = val;
        if (livePostError) livePostError = null;
      }}
      onSubmitLiveNote={handleSubmitLiveNote}
    />
  {/if}

  <!-- Click-spotlight directed connection summary pill -->
  {#if spotlight && !isEmptyGraph}
    <div
      class={`${hideOnMobileSheet} absolute bottom-11 left-3 md:left-4 z-20 flex-wrap items-center gap-2.5 rounded-2xl border glass-panel px-3 py-2 text-xs max-w-[calc(100%-5rem)]`}
    >
      <Avatar
        width={26}
        pubKey={spotlight.pubKey}
        name={spotlight.isPlaceholder ? "" : spotlight.name}
        picture={spotlight.picture}
        showBadge={false}
        showTooltip={false}
      />
      <UserName
        pubKey={spotlight.pubKey}
        name={spotlight.isPlaceholder ? "" : spotlight.name}
        className="max-w-[150px] truncate"
        realClassName="font-semibold text-white"
        placeholderClassName="italic font-normal text-slate-300"
      />
      <div class="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
        <button
          type="button"
          disabled={spotlight.mutualCount === 0}
          aria-pressed={spotlight.filter.mutual}
          onclick={() => renderer?.setSpotlightFilter({ mutual: !spotlight!.filter.mutual })}
          class={`flex items-center gap-1 px-2 py-0.5 rounded-full border transition-colors ${
            spotlight.mutualCount === 0
              ? "border-slate-800/50 bg-slate-900/25 text-slate-500 opacity-55 cursor-not-allowed"
              : spotlight.filter.mutual
                ? "border-emerald-400/50 bg-emerald-500/20 text-emerald-100 hover:bg-emerald-500/25 cursor-pointer"
                : "border-slate-700/60 bg-slate-900/40 text-slate-400 hover:text-slate-200 hover:border-slate-500/70 cursor-pointer"
          }`}
          title={spotlight.mutualCount === 0
            ? "No mutual follows"
            : spotlight.filter.mutual
              ? "Hide mutual follows (emerald lines)"
              : "Show mutual follows (emerald lines)"}
        >
          <span class="font-bold leading-none" style:color={EDGE_MUTUAL_CSS}>↔</span>
          {spotlight.mutualCount.toLocaleString()} mutual
        </button>
        <button
          type="button"
          disabled={spotlight.outgoingCount === 0}
          aria-pressed={spotlight.filter.outgoing}
          onclick={() => renderer?.setSpotlightFilter({ outgoing: !spotlight!.filter.outgoing })}
          class={`flex items-center gap-1 px-2 py-0.5 rounded-full border transition-colors ${
            spotlight.outgoingCount === 0
              ? "border-slate-800/50 bg-slate-900/25 text-slate-500 opacity-55 cursor-not-allowed"
              : spotlight.filter.outgoing
                ? "border-sky-400/50 bg-sky-500/20 text-sky-100 hover:bg-sky-500/25 cursor-pointer"
                : "border-slate-700/60 bg-slate-900/40 text-slate-400 hover:text-slate-200 hover:border-slate-500/70 cursor-pointer"
          }`}
          title={spotlight.outgoingCount === 0
            ? "No one-way following"
            : spotlight.filter.outgoing
              ? "Hide one-way following (cyan lines)"
              : "Show one-way following (cyan lines)"}
        >
          <span class="font-bold leading-none" style:color={EDGE_OUTGOING_CSS}>→</span>
          {spotlight.outgoingCount.toLocaleString()} following
        </button>
        <button
          type="button"
          disabled={spotlight.incomingCount === 0}
          aria-pressed={spotlight.filter.incoming}
          onclick={() => renderer?.setSpotlightFilter({ incoming: !spotlight!.filter.incoming })}
          class={`flex items-center gap-1 px-2 py-0.5 rounded-full border transition-colors ${
            spotlight.incomingCount === 0
              ? "border-slate-800/50 bg-slate-900/25 text-slate-500 opacity-55 cursor-not-allowed"
              : spotlight.filter.incoming
                ? "border-amber-400/50 bg-amber-500/20 text-amber-100 hover:bg-amber-500/25 cursor-pointer"
                : "border-slate-700/60 bg-slate-900/40 text-slate-400 hover:text-slate-200 hover:border-slate-500/70 cursor-pointer"
          }`}
          title={spotlight.incomingCount === 0
            ? "No one-way followers"
            : spotlight.filter.incoming
              ? "Hide one-way followers (amber lines)"
              : "Show top one-way followers (amber lines)"}
        >
          <span class="font-bold leading-none" style:color={EDGE_INCOMING_CSS}>←</span>
          {spotlight.incomingCount.toLocaleString()} followers
        </button>
      </div>
      {#if spotlight.pubKey !== rootPubKey}
        <button
          type="button"
          disabled={spotlight.followingCount === 0}
          onclick={() => onViewAsUser(spotlight!.pubKey)}
          class={`px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
            spotlight.followingCount > 0
              ? "glass-btn-primary cursor-pointer"
              : "border border-slate-700/55 bg-slate-800/45 text-slate-400 opacity-60 cursor-not-allowed"
          }`}
          title={spotlight.followingCount > 0
            ? "View graph from this user's perspective"
            : "No follow list found for this user"}
        >
          View as
        </button>
      {/if}
      <button
        type="button"
        onclick={() => renderer?.clearSpotlight()}
        class="px-1.5 py-0.5 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] cursor-pointer"
        title="Clear highlight (Esc)"
        aria-label="Clear highlight"
      >
        ✕
      </button>
    </div>
  {/if}

  <!-- Optional touchscreen 3D Virtual Flight Stick + Altitude Controls -->
  {#if is3D && flyMode3D && isTouchDevice && !isEmptyGraph && mobileSheetState !== "expanded"}
    <TouchFlightControls
      onMoveInput={handleVirtualFlightInput}
      className={`absolute left-3 md:left-4 z-20 transition-[bottom] duration-200 ${
        mobileSheetState === "compact"
          ? "bottom-[calc(46dvh+0.75rem)] md:bottom-[5.25rem]"
          : liveFeedOpen
            ? liveComposerUser && onPostLiveNote
              ? "bottom-[15.75rem]"
              : "bottom-[13.25rem]"
            : "bottom-[5.25rem]"
      }`}
    />
  {/if}

  <!-- Floating Maps-style Bottom-Right Zoom & Fit Controls -->
  <div
    class={`absolute right-3 md:right-4 z-20 flex-col items-center gap-2 transition-[bottom] duration-200 ${
      mobileSheetState === "expanded"
        ? "hidden md:flex md:bottom-11"
        : mobileSheetState === "compact"
          ? "flex bottom-[calc(46dvh+0.75rem)] md:bottom-11"
          : "flex bottom-11"
    }`}
  >
    <div class="flex flex-col rounded-2xl border glass-control overflow-hidden">
      <button
        type="button"
        onclick={() => renderer?.zoomBy(0.68)}
        class="w-10 h-10 flex items-center justify-center text-slate-200 hover:text-white hover:bg-slate-700/60 transition-colors cursor-pointer"
        aria-label="Zoom in"
        title="Zoom in"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
          <path
            d="M10.75 4.75a.75.75 0 00-1.5 0v4.5h-4.5a.75.75 0 000 1.5h4.5v4.5a.75.75 0 001.5 0v-4.5h4.5a.75.75 0 000-1.5h-4.5v-4.5z"
          />
        </svg>
      </button>
      <div class="h-px bg-slate-600/45"></div>
      <button
        type="button"
        onclick={() => renderer?.zoomBy(1.46)}
        class="w-10 h-10 flex items-center justify-center text-slate-200 hover:text-white hover:bg-slate-700/60 transition-colors cursor-pointer"
        aria-label="Zoom out"
        title="Zoom out"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
          <path
            fill-rule="evenodd"
            d="M4 10a.75.75 0 01.75-.75h10.5a.75.75 0 010 1.5H4.75A.75.75 0 014 10z"
            clip-rule="evenodd"
          />
        </svg>
      </button>
    </div>

    <button
      type="button"
      onclick={() => renderer?.resetCamera()}
      class="w-10 h-10 rounded-full border glass-control glass-control-interactive flex items-center justify-center text-slate-200 hover:text-white transition-colors cursor-pointer"
      aria-label="Fit graph to view"
      title="Recenter & fit graph"
    >
      <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
        <path
          fill-rule="evenodd"
          d="M10 2a.75.75 0 01.75.75v1.31a6.002 6.002 0 015.19 5.19h1.31a.75.75 0 010 1.5h-1.31a6.002 6.002 0 01-5.19 5.19v1.31a.75.75 0 01-1.5 0v-1.31a6.002 6.002 0 01-5.19-5.19H2.75a.75.75 0 010-1.5h1.31a6.002 6.002 0 015.19-5.19V2.75A.75.75 0 0110 2zm0 3.5a4.5 4.5 0 100 9 4.5 4.5 0 000-9zm0 2.5a2 2 0 100 4 2 2 0 000-4z"
          clip-rule="evenodd"
        />
      </svg>
    </button>
  </div>

  <!-- Compact bottom status + keyboard hint -->
  <div
    class={`${hideOnMobileSheet} pointer-events-none absolute bottom-2.5 left-3 md:left-4 right-3 md:right-4 z-10 items-center justify-between gap-2 text-[11px] text-slate-400`}
  >
    <div class="glass-control border border-slate-700/55 px-2.5 py-1 rounded-full truncate tabular-nums [contain:layout_style]">
      {meta.nodeCount.toLocaleString()} stars · {formatCompact(meta.pairCount)} {meta.pairCount === 1 ? "link" : "links"}{#if clusterCount > 1}{" · "}{clusterCount} clusters{/if}{#if liveActive && liveStats}{#if liveStats.connectedRelays > 0}{" · "}{liveStats.connectedRelays} relays{/if}{#if liveStats.peerCount > 0}{" · "}{liveStats.peerCount} P2P{/if}{#if liveStats.totalMatched > 0}{" · "}{liveStats.totalMatched} live{/if}{/if}{#if isDev && layoutSettleMs > 0}{" · "}{Math.round(layoutSettleMs)}ms{/if}{#if fps > 0}{" · "}{fps} fps{/if}
    </div>
    {#if is3D && flyMode3D && pointerLocked}
      <div
        data-testid="fly-pointer-lock-banner"
        class="hidden md:flex items-center gap-2 glass-control border border-violet-400/55 bg-violet-950/55 text-violet-100 px-3 py-1 rounded-full shrink-0"
      >
        <span class="w-1.5 h-1.5 rounded-full bg-violet-300 animate-pulse"></span>
        <span>FPS look active · WASD fly · Space/Q up/down · Esc or right-click to unlock</span>
      </div>
    {:else}
      <div class="hidden lg:flex items-center gap-2 glass-control border border-slate-700/55 px-2.5 py-1 rounded-full shrink-0">
        <span>
          {#if spotlight}
            Click again to hide links · Esc to clear
          {:else if hasSelection}
            Click again for links · Esc to clear
          {:else if is3D}
            {flyMode3D
              ? "WASD fly · Drag or click canvas for FPS look"
              : "Drag rotate · Scroll zoom · Shift/right-drag pan"}
          {:else}
            Click select · 2nd links · WASD pan
          {/if}
        </span>
        {#if is3D && flyMode3D && !isTouchDevice}
          <button
            type="button"
            data-testid="fly-lock-mouse-btn"
            onclick={() => renderer?.requestPointerLock()}
            class="pointer-events-auto px-2 py-0.5 rounded-full bg-violet-500/25 hover:bg-violet-500/40 border border-violet-400/45 text-violet-100 text-[10px] font-medium transition-colors cursor-pointer"
            title="Capture mouse cursor for hands-free FPS mouse look (shortcut: F, Esc to exit)"
          >
            Lock mouse
          </button>
        {/if}
      </div>
    {/if}
  </div>
</div>
