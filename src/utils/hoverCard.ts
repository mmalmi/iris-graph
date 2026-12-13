export const HOVER_CARD_OPEN_DELAY_MS = 300;
export const HOVER_CARD_CLOSE_DELAY_MS = 220;

const HOVER_MEDIA_QUERY = "(hover: hover) and (pointer: fine)";
const hoverListeners = new Set<(capable: boolean) => void>();
const activeCardClosers = new Map<symbol, () => void>();
let sharedHoverMedia: MediaQueryList | null = null;
let sharedHoverCapable = false;

export function closeAllHoverCards(): void {
  for (const closeCard of activeCardClosers.values()) {
    closeCard();
  }
}

export function registerHoverCardOwner(onOtherOpened: () => void): {
  claim: () => void;
  destroy: () => void;
} {
  const id = Symbol("hover-card-owner");
  activeCardClosers.set(id, onOtherOpened);
  return {
    claim() {
      for (const [otherId, closeOther] of activeCardClosers) {
        if (otherId !== id) {
          closeOther();
        }
      }
    },
    destroy() {
      activeCardClosers.delete(id);
    },
  };
}

function onSharedHoverChange(): void {
  sharedHoverCapable = Boolean(sharedHoverMedia?.matches);
  for (const listener of hoverListeners) {
    listener(sharedHoverCapable);
  }
}

export function isHoverCapableViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(HOVER_MEDIA_QUERY).matches;
}

export function subscribeHoverCapability(listener: (capable: boolean) => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    listener(false);
    return () => undefined;
  }
  if (!sharedHoverMedia) {
    sharedHoverMedia = window.matchMedia(HOVER_MEDIA_QUERY);
    sharedHoverCapable = sharedHoverMedia.matches;
    sharedHoverMedia.addEventListener("change", onSharedHoverChange);
  }
  hoverListeners.add(listener);
  listener(sharedHoverCapable);
  return () => {
    hoverListeners.delete(listener);
    if (hoverListeners.size === 0 && sharedHoverMedia) {
      sharedHoverMedia.removeEventListener("change", onSharedHoverChange);
      sharedHoverMedia = null;
    }
  };
}

export interface HoverCardRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export function computeHoverCardPosition(params: {
  anchorRect: HoverCardRect;
  cardWidth: number;
  cardHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  padding?: number;
  gap?: number;
}): { left: number; top: number } {
  const {
    anchorRect,
    cardWidth,
    cardHeight,
    viewportWidth,
    viewportHeight,
    padding = 12,
    gap = 10,
  } = params;
  const maxLeft = Math.max(padding, viewportWidth - cardWidth - padding);
  const left = Math.min(maxLeft, Math.max(padding, Math.round(anchorRect.left)));
  const below = Math.round(anchorRect.bottom + gap);
  const above = Math.round(anchorRect.top - cardHeight - gap);
  const top =
    below + cardHeight <= viewportHeight - padding
      ? below
      : Math.max(padding, above);
  return { left, top };
}

export function isHoverCardAnchorVisible(anchor: HTMLElement): boolean {
  if (
    !anchor.isConnected ||
    anchor.getClientRects().length === 0 ||
    anchor.closest("[inert], [hidden]")
  ) {
    return false;
  }
  const rect = anchor.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return false;
  }
  if (
    typeof window !== "undefined" &&
    (rect.bottom <= 0 ||
      rect.top >= window.innerHeight ||
      rect.right <= 0 ||
      rect.left >= window.innerWidth)
  ) {
    return false;
  }
  const vScroller = anchor.closest<HTMLElement>(".overflow-y-auto");
  if (vScroller) {
    const sRect = vScroller.getBoundingClientRect();
    if (rect.bottom <= sRect.top + 1 || rect.top >= sRect.bottom - 1) {
      return false;
    }
  }
  const hScroller = anchor.closest<HTMLElement>(".overflow-x-auto");
  if (hScroller) {
    const sRect = hScroller.getBoundingClientRect();
    if (rect.right <= sRect.left + 1 || rect.left >= sRect.right - 1) {
      return false;
    }
  }
  return true;
}

export type HoverCardTarget<TAnchor = HTMLElement> = {
  pubkey: string;
  anchor: TAnchor;
  groupId?: string;
};

export type ProfileHoverControllerDeps<TAnchor = HTMLElement> = {
  canOpen: () => boolean;
  getRoute: () => unknown;
  isAnchorVisible: (anchor: TAnchor) => boolean;
  onChange: (target: HoverCardTarget<TAnchor> | null) => void;
  setTimeoutFn?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
  queueMicrotaskFn?: (callback: () => void) => void;
};

export function createProfileHoverController<TAnchor = HTMLElement>(
  deps: ProfileHoverControllerDeps<TAnchor>
) {
  const scheduleTimer = deps.setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms));
  const cancelTimer = deps.clearTimeoutFn ?? ((timer) => clearTimeout(timer));
  const deferMicrotask = deps.queueMicrotaskFn ?? ((cb) => queueMicrotask(cb));

  let current: HoverCardTarget<TAnchor> | null = null;
  let openTimer: ReturnType<typeof setTimeout> | null = null;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  let overCard = false;
  let suppressedFocusAnchor: TAnchor | null = null;

  function clearOpenTimer(): void {
    if (openTimer !== null) {
      cancelTimer(openTimer);
      openTimer = null;
    }
  }

  function clearCloseTimer(): void {
    if (closeTimer !== null) {
      cancelTimer(closeTimer);
      closeTimer = null;
    }
  }

  function setCurrent(next: HoverCardTarget<TAnchor> | null): void {
    if (
      current?.pubkey === next?.pubkey &&
      current?.anchor === next?.anchor &&
      current?.groupId === next?.groupId
    ) {
      return;
    }
    current = next;
    deps.onChange(current);
  }

  function scheduleClose(delay = HOVER_CARD_CLOSE_DELAY_MS): void {
    clearOpenTimer();
    clearCloseTimer();
    if (!current) {
      return;
    }
    closeTimer = scheduleTimer(() => {
      closeTimer = null;
      if (!overCard) {
        setCurrent(null);
      }
    }, delay);
  }

  function enterTarget(
    anchor: TAnchor,
    pubkey: string,
    delay = HOVER_CARD_OPEN_DELAY_MS,
    groupId?: string
  ): void {
    if (!deps.canOpen()) {
      return;
    }
    clearCloseTimer();
    // Moving between the same actor's avatar and name in one row (or re-entering
    // the active anchor) keeps the card steady instead of jumping under the pointer.
    if (
      current &&
      current.pubkey === pubkey &&
      (current.anchor === anchor || (groupId !== undefined && current.groupId === groupId))
    ) {
      clearOpenTimer();
      return;
    }
    clearOpenTimer();
    const route = deps.getRoute();
    openTimer = scheduleTimer(() => {
      openTimer = null;
      if (deps.canOpen() && route === deps.getRoute() && deps.isAnchorVisible(anchor)) {
        setCurrent({ pubkey, anchor, groupId });
      }
    }, delay);
  }

  function leaveTarget(): void {
    clearOpenTimer();
    if (overCard || !current) {
      return;
    }
    scheduleClose();
  }

  function focusTarget(anchor: TAnchor, pubkey: string, groupId?: string): void {
    if (suppressedFocusAnchor === anchor) {
      suppressedFocusAnchor = null;
      return;
    }
    enterTarget(anchor, pubkey, 0, groupId);
  }

  function blurTarget(): void {
    suppressedFocusAnchor = null;
    leaveTarget();
  }

  function enterCard(): void {
    overCard = true;
    clearOpenTimer();
    clearCloseTimer();
    if (!deps.canOpen()) {
      close();
    }
  }

  function leaveCard(): void {
    overCard = false;
    scheduleClose();
  }

  function close(options?: { suppressFocusAnchor?: TAnchor | null }): void {
    clearOpenTimer();
    clearCloseTimer();
    overCard = false;
    const suppress = options?.suppressFocusAnchor ?? null;
    suppressedFocusAnchor = suppress;
    if (suppress !== null) {
      deferMicrotask(() => {
        if (suppressedFocusAnchor === suppress) {
          suppressedFocusAnchor = null;
        }
      });
    }
    setCurrent(null);
  }

  function syncEnabled(): void {
    if (!deps.canOpen()) {
      close();
    }
  }

  function destroy(): void {
    clearOpenTimer();
    clearCloseTimer();
    overCard = false;
    suppressedFocusAnchor = null;
    current = null;
  }

  return {
    enterTarget,
    leaveTarget,
    focusTarget,
    blurTarget,
    enterCard,
    leaveCard,
    close,
    syncEnabled,
    destroy,
  };
}
