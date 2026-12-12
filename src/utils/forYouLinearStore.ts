/**
 * Ultra-thin lazy coordinator for the local Bayesian Ridge `For You` linear model.
 * Keeps cold-start JS overhead near zero by dynamically importing `./forYouLinearModel`
 * only when stored activity exists or when the user engages with a post/thread.
 */
import type { NostrEvent } from "nostr-pubsub";
import { writable } from "svelte/store";
import type { NoteEngagementSummary } from "./noteParser";
import type { ForYouLinearRuntime, ForYouSignalKind } from "./forYouLinearModel";

const STORAGE_KEY = "iris.graph.forYouLinear.v1";
const HEX_64_RE = /^[0-9a-f]{64}$/;
const MIN_DWELL_MS = 4_000;
const MAX_DWELL_MS = 45_000;
const EMPTY_SCORES: ReadonlyMap<string, number> = new Map();

export const forYouLinearVersion = writable(0);

let runtime: ForYouLinearRuntime | undefined;
let loading: Promise<ForYouLinearRuntime> | undefined;

function viewerKey(pubkey: string | null | undefined): string {
  const pk = pubkey?.trim().toLowerCase();
  return pk && HEX_64_RE.test(pk) ? pk : "guest";
}

function hasStoredData(): boolean {
  try {
    return Boolean(globalThis.localStorage?.getItem(STORAGE_KEY));
  } catch {
    return false;
  }
}

function ensureRuntime(): Promise<ForYouLinearRuntime> {
  if (runtime) return Promise.resolve(runtime);
  loading ??= import("./forYouLinearModel").then((m) => {
    runtime = m.createForYouLinearRuntime();
    forYouLinearVersion.update((v) => v + 1);
    return runtime;
  });
  return loading;
}

export function recordForYouEngagement(
  viewerPubkey: string | null | undefined,
  event: NostrEvent,
  kind: ForYouSignalKind,
  dwellMs?: number
): void {
  const viewer = viewerKey(viewerPubkey);
  if (!event || event.pubkey?.toLowerCase() === viewer) return;
  const apply = (rt: ForYouLinearRuntime) => {
    if (rt.record(viewer, event, kind, dwellMs)) {
      forYouLinearVersion.update((v) => v + 1);
    }
  };
  if (runtime) apply(runtime);
  else void ensureRuntime().then(apply).catch(() => {});
}

/**
 * Track active thread reading duration with zero timers and zero observers.
 * Pauses while hidden or blurred, and upgrades dwell duration on leave if >= 4s.
 */
export function startForYouThreadRead(
  viewerPubkey: string | null | undefined,
  event: NostrEvent
): () => void {
  const viewer = viewerKey(viewerPubkey);
  if (!event || event.pubkey?.toLowerCase() === viewer) return () => {};
  recordForYouEngagement(viewerPubkey, event, "open");

  let activeMs = 0;
  let resumedAt =
    typeof document !== "undefined" && !document.hidden && document.hasFocus?.() !== false
      ? performance.now()
      : 0;
  let stopped = false;

  const pause = () => {
    if (resumedAt > 0) {
      activeMs = Math.min(MAX_DWELL_MS, activeMs + Math.max(0, performance.now() - resumedAt));
      resumedAt = 0;
    }
  };
  const resume = () => {
    if (!stopped && resumedAt === 0 && !document.hidden) resumedAt = performance.now();
  };
  const onVisibility = () => {
    if (document.hidden) pause();
    else resume();
  };

  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  if (typeof window !== "undefined") {
    window.addEventListener("blur", pause);
    window.addEventListener("focus", resume);
    window.addEventListener("pagehide", pause);
  }

  return () => {
    if (stopped) return;
    stopped = true;
    pause();
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    if (typeof window !== "undefined") {
      window.removeEventListener("blur", pause);
      window.removeEventListener("focus", resume);
      window.removeEventListener("pagehide", pause);
    }
    if (activeMs >= MIN_DWELL_MS) recordForYouEngagement(viewerPubkey, event, "open", activeMs);
  };
}

export function syncForYouLinear(input: {
  viewerPubkey: string | null | undefined;
  active: boolean;
  events: readonly NostrEvent[];
  getEngagement: (noteId: string) => NoteEngagementSummary | undefined;
  follows: ReadonlySet<string>;
}): void {
  const viewer = viewerKey(input.viewerPubkey);
  if (!input.active || input.events.length === 0) {
    runtime?.cancel();
    return;
  }
  const runSync = (rt: ForYouLinearRuntime) => {
    if (typeof document !== "undefined" && document.hidden) return;
    rt.sync({
      viewer,
      events: input.events,
      getEngagement: input.getEngagement,
      follows: input.follows,
      onUpdate: () => forYouLinearVersion.update((v) => v + 1),
    });
  };
  if (runtime) {
    runSync(runtime);
    return;
  }
  if (!hasStoredData()) {
    // Only lazily wake model if signed-in viewer has observable reactions/reposts/zaps in current batch
    const hasNet =
      viewer !== "guest" &&
      input.events.some((ev) => {
        const eng = input.getEngagement(ev.id.toLowerCase());
        return Boolean(eng && (eng.viewerReacted || eng.viewerReposted || eng.viewerZapped));
      });
    if (!hasNet) return;
  }
  void ensureRuntime().then(runSync).catch(() => {});
}

export function getForYouPersonalScores(
  viewerPubkey: string | null | undefined,
  events: readonly NostrEvent[],
  getEngagement: (noteId: string) => NoteEngagementSummary | undefined,
  follows: ReadonlySet<string>,
  _version: number
): ReadonlyMap<string, number> {
  if (!runtime || events.length === 0) return EMPTY_SCORES;
  return runtime.score(viewerKey(viewerPubkey), events, getEngagement, follows);
}
