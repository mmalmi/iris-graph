// Tiny reactive event bus for opening / clearing `#hashtag` Topic View from anywhere
// (SearchBox, inline post `#hashtags` in NoteRichSegments, and Cluster Card topic chips).

type TopicViewListener = (tag: string | null) => void;

let activeTopicTag: string | null = null;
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

export function openTopicView(rawTag: string): void {
  const clean = normalizeTopicTag(rawTag);
  if (!clean) return;
  activeTopicTag = clean;
  for (const fn of listeners) fn(activeTopicTag);
}

export function clearTopicView(): void {
  if (activeTopicTag === null) return;
  activeTopicTag = null;
  for (const fn of listeners) fn(null);
}

export function subscribeTopicView(fn: TopicViewListener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
