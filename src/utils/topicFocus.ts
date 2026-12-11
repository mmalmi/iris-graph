// Route helpers for opening / clearing `#hashtag` Topic View from anywhere
// (SearchBox, inline post `#hashtags` in NoteRichSegments, ClusterCard topic chips, and `/t/<tag>` routes).

import { encodeTopicRoutePath, getRouteState, navigate } from "./router";

export function normalizeTopicTag(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, "")
    .replace(/[\s,.;:!?()[\]{}"'`]+$/g, "")
    .toLowerCase();
}

export function getActiveTopicView(): string | null {
  return getRouteState().paramTopicTag ?? null;
}

export function openTopicView(rawTag: string): void {
  const clean = normalizeTopicTag(rawTag);
  if (!clean) return;
  const route = getRouteState();
  if (route.paramTopicTag !== clean || route.paramSelectedUser || route.paramClusterId !== undefined) {
    navigate(encodeTopicRoutePath(clean));
  }
}

export function clearTopicView(): void {
  const route = getRouteState();
  if (route.paramTopicTag) {
    navigate("/");
  }
}

