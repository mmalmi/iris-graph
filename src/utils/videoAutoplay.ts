export interface VideoAutoplayOptions {
  /** Whether viewport autoplay is allowed (e.g. user preference). */
  enabled: boolean;
  /** Whether the enclosing card/route/slide is active and unobstructed. */
  active: boolean;
  /** Mute before autoplaying so browsers permit silent inline playback. */
  muted: boolean;
  /** Minimum visible fraction required to start/continue autoplay (default 0.5). */
  threshold?: number;
}

export type IntersectionLikeEntry = Pick<
  IntersectionObserverEntry,
  "isIntersecting" | "intersectionRatio" | "boundingClientRect" | "intersectionRect" | "rootBounds"
>;

const DEFAULT_THRESHOLD = 0.5;

type EntryHandler = (entry: IntersectionObserverEntry) => void;

let observerCtor: typeof IntersectionObserver | undefined;
const sharedObservers = new Map<
  number,
  { observer: IntersectionObserver; handlers: Map<Element, EntryHandler> }
>();

function observeIntersection(
  target: Element,
  threshold: number,
  handler: EntryHandler
): () => void {
  if (typeof IntersectionObserver === "undefined") {
    return () => {};
  }
  if (observerCtor !== IntersectionObserver) {
    for (const bucket of sharedObservers.values()) {
      bucket.observer.disconnect();
    }
    sharedObservers.clear();
    observerCtor = IntersectionObserver;
  }

  let bucket = sharedObservers.get(threshold);
  if (!bucket) {
    const handlers = new Map<Element, EntryHandler>();
    const thresholds = threshold > 0 && threshold < 1 ? [0, threshold] : [threshold];
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.length === 1) {
          const entry = entries[0]!;
          handlers.get(entry.target)?.(entry);
          return;
        }
        const latestByTarget = new Map<Element, IntersectionObserverEntry>();
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i]!;
          latestByTarget.set(entry.target, entry);
        }
        for (const [el, entry] of latestByTarget) {
          handlers.get(el)?.(entry);
        }
      },
      { threshold: thresholds }
    );
    bucket = { observer, handlers };
    sharedObservers.set(threshold, bucket);
  }

  bucket.handlers.set(target, handler);
  bucket.observer.observe(target);
  return () => {
    const current = sharedObservers.get(threshold);
    if (!current) return;
    current.handlers.delete(target);
    current.observer.unobserve(target);
    if (current.handlers.size === 0) {
      current.observer.disconnect();
      sharedObservers.delete(threshold);
    }
  };
}

export function isIntersectionEntryVisible(
  entry: IntersectionLikeEntry,
  threshold = DEFAULT_THRESHOLD
): boolean {
  if (!entry.isIntersecting) return false;
  if (entry.intersectionRatio >= threshold) return true;
  const rootHeight = entry.rootBounds?.height ?? 0;
  const targetHeight = entry.boundingClientRect?.height ?? 0;
  const targetWidth = entry.boundingClientRect?.width ?? 0;
  if (rootHeight > 0 && targetHeight > rootHeight && targetWidth > 0) {
    return (
      entry.intersectionRect.height >= rootHeight * threshold &&
      entry.intersectionRect.width >= targetWidth * threshold
    );
  }
  return false;
}

/**
 * Svelte action: start/stop HTML video playback according to viewport visibility.
 * - Starts muted (when `muted: true`) once at least `threshold` (default 50%) is visible
 *   in an active view and visible browser tab.
 * - Pauses when scrolled out of view, when the enclosing view becomes inactive, or when
 *   the tab is hidden — even for manually started videos.
 * - Keeps off-screen / inactive videos at `preload="none"` to avoid background fetches.
 */
export function videoAutoplay(video: HTMLVideoElement, initial: VideoAutoplayOptions) {
  let options = initial;
  let threshold = initial.threshold ?? DEFAULT_THRESHOLD;
  let visible = false;
  let intersecting = false;
  let hasObserved = false;
  let autoplaying = false;
  let wasAllowed = false;
  let generation = 0;
  let unobserve = () => {};

  const sync = () => {
    const tabVisible = typeof document === "undefined" || document.visibilityState !== "hidden";
    const onScreen = options.active && visible && tabVisible;
    const allowed = options.enabled && onScreen;
    const preload = allowed ? "metadata" : "none";
    if (video.preload !== preload) {
      video.preload = preload;
    }

    if (!allowed) {
      const shouldPause =
        autoplaying ||
        !options.active ||
        !tabVisible ||
        (hasObserved && !intersecting);
      wasAllowed = false;
      generation++;
      autoplaying = false;
      if (shouldPause) {
        video.pause();
      }
      return;
    }

    if (wasAllowed) {
      return;
    }

    wasAllowed = true;
    autoplaying = true;
    if (options.muted && !video.muted) {
      video.muted = true;
    }
    const current = ++generation;
    const playResult = video.play();
    if (playResult && typeof playResult.then === "function") {
      void playResult
        .then(() => {
          if (current !== generation || !autoplaying) {
            video.pause();
          }
        })
        .catch(() => {
          if (current === generation) {
            autoplaying = false;
          }
        });
    }
  };

  const handleIntersection: EntryHandler = (entry) => {
    hasObserved = true;
    intersecting = entry.isIntersecting;
    visible = isIntersectionEntryVisible(entry, threshold);
    sync();
  };

  const attachObserver = () => {
    unobserve();
    hasObserved = false;
    intersecting = false;
    visible = false;
    unobserve = observeIntersection(video, threshold, handleIntersection);
  };

  attachObserver();
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", sync);
  }
  sync();

  return {
    update(next: VideoAutoplayOptions) {
      const nextThreshold = next.threshold ?? DEFAULT_THRESHOLD;
      if (
        next.enabled === options.enabled &&
        next.active === options.active &&
        next.muted === options.muted &&
        nextThreshold === threshold
      ) {
        return;
      }
      const thresholdChanged = nextThreshold !== threshold;
      options = next;
      threshold = nextThreshold;
      if (thresholdChanged) {
        attachObserver();
      }
      sync();
    },
    destroy() {
      generation++;
      wasAllowed = false;
      autoplaying = false;
      video.pause();
      unobserve();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", sync);
      }
    },
  };
}
