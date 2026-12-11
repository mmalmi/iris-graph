import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { get } from "svelte/store";
import {
  isIntersectionEntryVisible,
  videoAutoplay,
  type IntersectionLikeEntry,
} from "../src/utils/videoAutoplay";
import { acquireMediaModalOpen, mediaModalOpen } from "../src/utils/mediaModal";
import { DEFAULT_APP_SETTINGS, normalizeAppSettings } from "../src/utils/settings";

type MockObserverInstance = {
  callback: IntersectionObserverCallback;
  options?: IntersectionObserverInit;
  targets: Set<Element>;
  disconnected: boolean;
};

let observers: MockObserverInstance[] = [];
let visibilityState: DocumentVisibilityState = "visible";
let visibilityListeners: Set<EventListener> = new Set();

class MockIntersectionObserver implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = "0px";
  readonly thresholds: readonly number[];
  private readonly record: MockObserverInstance;

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    const raw = options?.threshold ?? 0;
    this.thresholds = Array.isArray(raw) ? raw : [raw];
    this.record = {
      callback,
      options,
      targets: new Set(),
      disconnected: false,
    };
    observers.push(this.record);
  }

  observe(target: Element): void {
    this.record.targets.add(target);
  }

  unobserve(target: Element): void {
    this.record.targets.delete(target);
  }

  disconnect(): void {
    this.record.targets.clear();
    this.record.disconnected = true;
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

function createFakeVideo(playImpl?: () => Promise<void>) {
  let playCalls = 0;
  let pauseCalls = 0;
  const video = {
    preload: "none",
    muted: false,
    paused: true,
    play: vi.fn(() => {
      playCalls++;
      video.paused = false;
      return playImpl ? playImpl() : Promise.resolve();
    }),
    pause: vi.fn(() => {
      pauseCalls++;
      video.paused = true;
    }),
    get playCalls() {
      return playCalls;
    },
    get pauseCalls() {
      return pauseCalls;
    },
  };
  return video as unknown as HTMLVideoElement & {
    play: ReturnType<typeof vi.fn>;
    pause: ReturnType<typeof vi.fn>;
    playCalls: number;
    pauseCalls: number;
  };
}

function emitIntersection(
  target: Element,
  {
    isIntersecting,
    intersectionRatio,
    boundingHeight = 200,
    boundingWidth = 320,
    intersectionHeight = Math.round(boundingHeight * intersectionRatio),
    intersectionWidth = boundingWidth,
    rootHeight = 800,
  }: {
    isIntersecting: boolean;
    intersectionRatio: number;
    boundingHeight?: number;
    boundingWidth?: number;
    intersectionHeight?: number;
    intersectionWidth?: number;
    rootHeight?: number;
  }
) {
  const entry = {
    target,
    isIntersecting,
    intersectionRatio,
    boundingClientRect: { height: boundingHeight, width: boundingWidth } as DOMRectReadOnly,
    intersectionRect: { height: intersectionHeight, width: intersectionWidth } as DOMRectReadOnly,
    rootBounds: { height: rootHeight, width: 1280 } as DOMRectReadOnly,
    time: 0,
  } as IntersectionObserverEntry;

  for (const obs of observers) {
    if (obs.targets.has(target)) {
      obs.callback([entry], {} as IntersectionObserver);
    }
  }
}

function setDocumentVisibility(next: DocumentVisibilityState) {
  visibilityState = next;
  for (const listener of visibilityListeners) {
    listener({ type: "visibilitychange" } as Event);
  }
}

const origIntersectionObserver = globalThis.IntersectionObserver;
const origDocument = globalThis.document;

beforeEach(() => {
  observers = [];
  visibilityState = "visible";
  visibilityListeners = new Set();
  globalThis.IntersectionObserver =
    MockIntersectionObserver as unknown as typeof IntersectionObserver;
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener(type: string, fn: EventListener) {
        if (type === "visibilitychange") visibilityListeners.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        if (type === "visibilitychange") visibilityListeners.delete(fn);
      },
    },
  });
});

afterEach(() => {
  globalThis.IntersectionObserver = origIntersectionObserver;
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: origDocument,
  });
});

describe("videoAutoplay", () => {
  it("starts muted when entering viewport (>=50%), pauses when leaving, and manages preload", () => {
    const video = createFakeVideo();
    const handle = videoAutoplay(video, { enabled: true, active: true, muted: true });

    expect(video.preload).toBe("none");
    expect(video.play).not.toHaveBeenCalled();

    // Partially visible (<50%): stays paused
    emitIntersection(video as unknown as Element, { isIntersecting: true, intersectionRatio: 0.25 });
    expect(video.play).not.toHaveBeenCalled();
    expect(video.preload).toBe("none");

    // Enters viewport (>=50%): mutes, sets preload=metadata, and plays
    emitIntersection(video as unknown as Element, { isIntersecting: true, intersectionRatio: 0.6 });
    expect(video.muted).toBe(true);
    expect(video.preload).toBe("metadata");
    expect(video.play).toHaveBeenCalledTimes(1);

    // Leaves viewport (<50%): pauses and resets preload=none
    emitIntersection(video as unknown as Element, { isIntersecting: true, intersectionRatio: 0.2 });
    expect(video.pause).toHaveBeenCalledTimes(1);
    expect(video.preload).toBe("none");

    // Re-enters viewport: resumes playing
    emitIntersection(video as unknown as Element, { isIntersecting: true, intersectionRatio: 0.8 });
    expect(video.play).toHaveBeenCalledTimes(2);

    handle.destroy();
    expect(video.pause).toHaveBeenCalledTimes(2);
    expect(observers[0]?.disconnected).toBe(true);
  });

  it("does not re-trigger play or re-mute while already visible on repeated updates", () => {
    const video = createFakeVideo();
    const handle = videoAutoplay(video, { enabled: true, active: true, muted: true });

    emitIntersection(video as unknown as Element, { isIntersecting: true, intersectionRatio: 0.9 });
    expect(video.play).toHaveBeenCalledTimes(1);
    expect(video.muted).toBe(true);

    // User unmutes and pauses manually while still in view
    video.muted = false;
    video.pause();
    const pausesSoFar = video.pause.mock.calls.length;

    // Re-render passing equivalent options must NOT restart or re-mute
    handle.update({ enabled: true, active: true, muted: true });
    expect(video.play).toHaveBeenCalledTimes(1);
    expect(video.muted).toBe(false);
    expect(video.pause).toHaveBeenCalledTimes(pausesSoFar);

    handle.destroy();
  });

  it("pauses when inactive or tab hidden and resumes when active/visible again", () => {
    const video = createFakeVideo();
    const handle = videoAutoplay(video, { enabled: true, active: true, muted: true });

    emitIntersection(video as unknown as Element, { isIntersecting: true, intersectionRatio: 1 });
    expect(video.play).toHaveBeenCalledTimes(1);

    // Card becomes inactive / MediaModal opens
    handle.update({ enabled: true, active: false, muted: true });
    expect(video.pause).toHaveBeenCalledTimes(1);
    expect(video.preload).toBe("none");

    // Card becomes active again while still visible
    handle.update({ enabled: true, active: true, muted: true });
    expect(video.play).toHaveBeenCalledTimes(2);

    // Browser tab hidden
    setDocumentVisibility("hidden");
    expect(video.pause).toHaveBeenCalledTimes(2);

    // Browser tab visible again
    setDocumentVisibility("visible");
    expect(video.play).toHaveBeenCalledTimes(3);

    handle.destroy();
  });

  it("keeps videos idle when disabled, but still pauses manually played videos on scroll-out/hide", () => {
    const video = createFakeVideo();
    const handle = videoAutoplay(video, { enabled: false, active: true, muted: true });

    emitIntersection(video as unknown as Element, { isIntersecting: true, intersectionRatio: 1 });
    expect(video.play).not.toHaveBeenCalled();
    expect(video.preload).toBe("none");
    expect(video.muted).toBe(false);

    // User manually starts video
    video.paused = false;

    // Still partially intersecting -> user playback continues
    emitIntersection(video as unknown as Element, { isIntersecting: true, intersectionRatio: 0.25 });
    expect(video.pause).not.toHaveBeenCalled();

    // Completely scrolled out of view -> pauses
    emitIntersection(video as unknown as Element, { isIntersecting: false, intersectionRatio: 0 });
    expect(video.pause).toHaveBeenCalledTimes(1);

    handle.destroy();
  });

  it("cancels a late-resolving play() promise if the video already left the viewport", async () => {
    let resolvePlay!: () => void;
    const video = createFakeVideo(
      () =>
        new Promise<void>((res) => {
          resolvePlay = res;
        })
    );
    const handle = videoAutoplay(video, { enabled: true, active: true, muted: true });

    emitIntersection(video as unknown as Element, { isIntersecting: true, intersectionRatio: 1 });
    expect(video.play).toHaveBeenCalledTimes(1);

    // Leaves viewport before play() resolves
    emitIntersection(video as unknown as Element, { isIntersecting: false, intersectionRatio: 0 });
    expect(video.pause).toHaveBeenCalledTimes(1);

    resolvePlay();
    await Promise.resolve();
    expect(video.pause).toHaveBeenCalledTimes(2);

    handle.destroy();
  });

  it("shares one IntersectionObserver across multiple videos with the same threshold", () => {
    const v1 = createFakeVideo();
    const v2 = createFakeVideo();
    const h1 = videoAutoplay(v1, { enabled: true, active: true, muted: true });
    const h2 = videoAutoplay(v2, { enabled: true, active: true, muted: true });

    expect(observers).toHaveLength(1);
    expect(observers[0]?.targets.size).toBe(2);

    emitIntersection(v1 as unknown as Element, { isIntersecting: true, intersectionRatio: 0.9 });
    expect(v1.play).toHaveBeenCalledTimes(1);
    expect(v2.play).not.toHaveBeenCalled();

    h1.destroy();
    expect(observers[0]?.disconnected).toBe(false);
    h2.destroy();
    expect(observers[0]?.disconnected).toBe(true);
  });

  it("treats tall videos filling >=50% of viewport height as visible", () => {
    const entry: IntersectionLikeEntry = {
      isIntersecting: true,
      intersectionRatio: 0.4,
      boundingClientRect: { height: 1000, width: 320 } as DOMRectReadOnly,
      intersectionRect: { height: 400, width: 320 } as DOMRectReadOnly,
      rootBounds: { height: 500, width: 390 } as DOMRectReadOnly,
    };
    expect(isIntersectionEntryVisible(entry, 0.5)).toBe(true);
  });

  it("tracks mediaModalOpen reference count and normalizes autoplayVideos setting", () => {
    expect(get(mediaModalOpen)).toBe(false);
    const r1 = acquireMediaModalOpen();
    expect(get(mediaModalOpen)).toBe(true);
    const r2 = acquireMediaModalOpen();
    expect(get(mediaModalOpen)).toBe(true);
    r1();
    expect(get(mediaModalOpen)).toBe(true);
    r1(); // idempotent
    expect(get(mediaModalOpen)).toBe(true);
    r2();
    expect(get(mediaModalOpen)).toBe(false);

    expect(DEFAULT_APP_SETTINGS.autoplayVideos).toBe(true);
    expect(normalizeAppSettings({}).autoplayVideos).toBe(true);
    expect(normalizeAppSettings({ autoplayVideos: false }).autoplayVideos).toBe(false);
  });
});
