import { describe, expect, it } from "vitest";
import {
  HOVER_CARD_CLOSE_DELAY_MS,
  HOVER_CARD_OPEN_DELAY_MS,
  closeAllHoverCards,
  computeHoverCardPosition,
  createProfileHoverController,
  registerHoverCardOwner,
  type HoverCardTarget,
} from "../src/utils/hoverCard";

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { runAt: number; callback: () => void }>();
  const microtasks: Array<() => void> = [];

  return {
    setTimeoutFn(callback: () => void, delayMs: number) {
      const id = nextId++;
      timers.set(id, { runAt: now + delayMs, callback });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn(timer: ReturnType<typeof setTimeout>) {
      timers.delete(timer as unknown as number);
    },
    queueMicrotaskFn(callback: () => void) {
      microtasks.push(callback);
    },
    flushMicrotasks() {
      while (microtasks.length > 0) {
        microtasks.shift()!();
      }
    },
    advance(ms: number) {
      now += ms;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, entry]) => entry.runAt <= now)
          .sort((a, b) => a[1].runAt - b[1].runAt || a[0] - b[0]);
        if (due.length === 0) break;
        const [id, entry] = due[0]!;
        timers.delete(id);
        entry.callback();
      }
    },
  };
}

describe("profile hovercard controller", () => {
  it("keeps the open card steady when grazing another target on the way to the card", () => {
    const clock = createFakeClock();
    let current: HoverCardTarget<string> | null = null;
    const controller = createProfileHoverController<string>({
      canOpen: () => true,
      getRoute: () => "profile",
      isAnchorVisible: () => true,
      onChange: (next) => {
        current = next;
      },
      ...clock,
    });

    controller.enterTarget("author-1", "alice", HOVER_CARD_OPEN_DELAY_MS, "post-1");
    clock.advance(HOVER_CARD_OPEN_DELAY_MS);
    expect(current).toEqual({ pubkey: "alice", anchor: "author-1", groupId: "post-1" });

    // Grazing a nearby mention while moving diagonally down into Alice's card does not switch it.
    controller.enterTarget("mention-1", "bob", HOVER_CARD_OPEN_DELAY_MS, "post-1");
    clock.advance(50);
    expect(current).toEqual({ pubkey: "alice", anchor: "author-1", groupId: "post-1" });

    controller.leaveTarget();
    clock.advance(40);
    controller.enterCard();
    clock.advance(500);
    expect(current).toEqual({ pubkey: "alice", anchor: "author-1", groupId: "post-1" });

    controller.leaveCard();
    clock.advance(HOVER_CARD_CLOSE_DELAY_MS - 1);
    expect(current).toEqual({ pubkey: "alice", anchor: "author-1", groupId: "post-1" });
    clock.advance(1);
    expect(current).toBeNull();
  });

  it("keeps anchor steady inside a group and switches across actors or distinct rows", () => {
    const clock = createFakeClock();
    let current: HoverCardTarget<string> | null = null;
    const controller = createProfileHoverController<string>({
      canOpen: () => true,
      getRoute: () => "cluster",
      isAnchorVisible: () => true,
      onChange: (next) => {
        current = next;
      },
      ...clock,
    });

    controller.enterTarget("avatar-1", "alice", HOVER_CARD_OPEN_DELAY_MS, "row-1");
    clock.advance(HOVER_CARD_OPEN_DELAY_MS);
    expect(current).toEqual({ pubkey: "alice", anchor: "avatar-1", groupId: "row-1" });

    controller.enterTarget("name-1", "alice", HOVER_CARD_OPEN_DELAY_MS, "row-1");
    clock.advance(HOVER_CARD_OPEN_DELAY_MS);
    expect(current).toEqual({ pubkey: "alice", anchor: "avatar-1", groupId: "row-1" });

    controller.enterTarget("mention-2", "bob", HOVER_CARD_OPEN_DELAY_MS);
    clock.advance(HOVER_CARD_OPEN_DELAY_MS);
    expect(current).toEqual({ pubkey: "bob", anchor: "mention-2", groupId: undefined });

    controller.enterTarget("mention-3", "bob", HOVER_CARD_OPEN_DELAY_MS);
    clock.advance(HOVER_CARD_OPEN_DELAY_MS);
    expect(current).toEqual({ pubkey: "bob", anchor: "mention-3", groupId: undefined });
  });

  it("suppresses Escape focus restoration and respects route, visibility, and blocking guards", () => {
    const clock = createFakeClock();
    let enabled = true;
    let route = "profile";
    let visible = true;
    let current: HoverCardTarget<string> | null = null;
    const controller = createProfileHoverController<string>({
      canOpen: () => enabled,
      getRoute: () => route,
      isAnchorVisible: () => visible,
      onChange: (next) => {
        current = next;
      },
      ...clock,
    });

    controller.focusTarget("author-1", "alice", "post-1");
    clock.advance(0);
    expect(current).toEqual({ pubkey: "alice", anchor: "author-1", groupId: "post-1" });

    controller.close({ suppressFocusAnchor: "author-1" });
    expect(current).toBeNull();
    controller.focusTarget("author-1", "alice", "post-1");
    clock.advance(0);
    expect(current).toBeNull();

    clock.flushMicrotasks();
    controller.focusTarget("author-1", "alice", "post-1");
    clock.advance(0);
    expect(current).toEqual({ pubkey: "alice", anchor: "author-1", groupId: "post-1" });

    enabled = false;
    controller.syncEnabled();
    expect(current).toBeNull();

    enabled = true;
    controller.enterTarget("author-1", "alice", HOVER_CARD_OPEN_DELAY_MS, "post-1");
    route = "thread";
    clock.advance(HOVER_CARD_OPEN_DELAY_MS);
    expect(current).toBeNull();

    route = "profile";
    visible = false;
    controller.enterTarget("author-1", "alice", HOVER_CARD_OPEN_DELAY_MS, "post-1");
    clock.advance(HOVER_CARD_OPEN_DELAY_MS);
    expect(current).toBeNull();
  });

  it("enforces single-owner coordination and closeAllHoverCards", () => {
    let firstClosed = 0;
    let secondClosed = 0;
    const first = registerHoverCardOwner(() => {
      firstClosed += 1;
    });
    const second = registerHoverCardOwner(() => {
      secondClosed += 1;
    });
    try {
      second.claim();
      expect(firstClosed).toBe(1);
      expect(secondClosed).toBe(0);

      closeAllHoverCards();
      expect(firstClosed).toBe(2);
      expect(secondClosed).toBe(1);
    } finally {
      first.destroy();
      second.destroy();
    }
  });

  it("positions cards below when space permits, flips above near bottom, and clamps horizontally", () => {
    const below = computeHoverCardPosition({
      anchorRect: { left: 40, top: 200, right: 160, bottom: 222, width: 120, height: 22 },
      cardWidth: 340,
      cardHeight: 160,
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    expect(below).toEqual({ left: 40, top: 232 });

    const flippedAbove = computeHoverCardPosition({
      anchorRect: { left: 24, top: 720, right: 140, bottom: 740, width: 116, height: 20 },
      cardWidth: 340,
      cardHeight: 160,
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    expect(flippedAbove).toEqual({ left: 24, top: 550 });

    const clampedRight = computeHoverCardPosition({
      anchorRect: { left: 1120, top: 100, right: 1240, bottom: 122, width: 120, height: 22 },
      cardWidth: 340,
      cardHeight: 140,
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    expect(clampedRight).toEqual({ left: 928, top: 132 });
  });
});
