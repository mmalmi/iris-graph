// Tiny reactive event bus for opening / clearing `#hashtag` Topic View from anywhere
// (SearchBox, inline post `#hashtags` in NoteRichSegments, Cluster Card topic chips, and `/t/<tag>` routes).

import { encodeTopicRoutePath, getRouteState, navigate } from "./router";

type TopicViewListener = (tag: string | null) => void;

let activeTopicTag: string | null = getRouteState().paramTopicTag ?? null;
const listeners = new Set<TopicViewListener>();

export function normalizeTopicTag(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, "")
    .replace(/[\s,.;:!?()[\]{}"'`]+$/g, "")
    .toLowerCase();
}

export function getActiveTopicView(): string | null {
  return activeTopicTag;
}

export function openTopicView(rawTag: string, options?: { syncRoute?: boolean }): void {
  const clean = normalizeTopicTag(rawTag);
  if (!clean) return;
  const changed = activeTopicTag !== clean;
  activeTopicTag = clean;

  if (options?.syncRoute !== false) {
    const route = getRouteState();
    // Push `/t/<tag>` when no profile/thread card is currently occupying the URL;
    // when a profile/thread card is open, keep it open side-by-side and restore `/t/<tag>` on panel close.
    if (!route.paramSelectedUser && route.paramTopicTag !== clean) {
      navigate(encodeTopicRoutePath(clean));
    }
  }

  if (changed) {
    for (const fn of listeners) fn(activeTopicTag);
  }
}

export function clearTopicView(options?: { syncRoute?: boolean }): void {
  const hadTag = activeTopicTag !== null;
  activeTopicTag = null;

  if (options?.syncRoute !== false) {
    const route = getRouteState();
    if (route.paramTopicTag) {
      navigate("/");
    }
  }

  if (hadTag) {
    for (const fn of listeners) fn(null);
  }
}

export function subscribeTopicView(fn: TopicViewListener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

