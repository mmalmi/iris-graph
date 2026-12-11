import type { NostrEvent } from "nostr-pubsub";
import { writable } from "svelte/store";

let openModalCount = 0;
const mediaModalOpenStore = writable(false);

export const mediaModalOpen = {
  subscribe: mediaModalOpenStore.subscribe,
};

export function acquireMediaModalOpen(): () => void {
  openModalCount += 1;
  if (openModalCount === 1) {
    mediaModalOpenStore.set(true);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openModalCount = Math.max(0, openModalCount - 1);
    if (openModalCount === 0) {
      mediaModalOpenStore.set(false);
    }
  };
}

export interface MediaModalItem {
  kind: "image" | "video" | "youtube" | "audio";
  url: string;
  embedUrl?: string;
  label?: string;
  alt?: string;
  blurhash?: string;
  width?: number;
  height?: number;
  isHashtree?: boolean;
  filename?: string;
  /** Optional source post event so lightbox viewers (e.g. from Media Grid) can open the thread. */
  event?: NostrEvent;
}

export type CarouselSlide = {
  item: MediaModalItem;
  index: number;
  position: -1 | 0 | 1;
  key: string;
};

export function wrapMediaIndex(value: number, length: number): number {
  if (length <= 0) return 0;
  return ((value % length) + length) % length;
}

export function buildMediaModalSlides(
  centerSlot: number,
  items: MediaModalItem[]
): CarouselSlide[] {
  if (items.length === 0) return [];
  // Active item first in DOM order so focus, screen readers, and test selectors hit it first.
  const positions: Array<-1 | 0 | 1> = items.length === 1 ? [0] : [0, -1, 1];
  return positions.map((position) => {
    const slot = centerSlot + position;
    const index = wrapMediaIndex(slot, items.length);
    const item = items[index]!;
    const key = `${items.length === 2 ? slot : index}:${item.kind}:${item.url}`;
    return { item, index, position, key };
  });
}

export function isCarouselControlTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(target.closest("[data-carousel-control], video, audio, iframe, input, textarea, select"))
  );
}
