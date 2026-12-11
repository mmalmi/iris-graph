// Bandwidth-optimized `#hashtag` Topic View search over the active social graph.
// Uses a single bounded kind-1 `#t` relay REQ, immediately filters to in-graph authors,
// seeds from already-cached sampled posts for zero-ms hits, and caches results per session.

import {
  expandTopicSearchTags,
  getCachedAuthorPostsSnapshot,
} from "./clusterTopicLabeler";
import { fetchTopicHashtagPosts, type SampledAuthorPost } from "./liveNostr";
import { normalizeTopicTag } from "./topicFocus";

export interface TopicSearchMatch {
  pubKey: string;
  nodeIdx: number;
  post: SampledAuthorPost;
}

export interface TopicSearchState {
  tag: string;
  queryTags: string[];
  loading: boolean;
  fromCache: boolean;
  /** Distinct in-graph authors matched, ordered by latest matching post timestamp desc. */
  authors: TopicSearchMatch[];
  /** Node indices of all matched in-graph authors (for GPU highlight). */
  matchedIndices: Set<number>;
  /** Newly matched node indices in this update (for live sparkle bursts). */
  sparkleIndices: number[];
}

interface CachedTopicResult {
  ts: number;
  posts: SampledAuthorPost[];
}

const MAX_CACHED_TOPICS = 25;
const CACHE_TTL_MS = 5 * 60_000;
const topicCache = new Map<string, CachedTopicResult>();

function getCachedTopicPosts(key: string): SampledAuthorPost[] | null {
  const hit = topicCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    topicCache.delete(key);
    return null;
  }
  // LRU refresh
  topicCache.delete(key);
  topicCache.set(key, hit);
  return hit.posts;
}

function rememberTopicPosts(key: string, posts: SampledAuthorPost[]): void {
  if (posts.length === 0) return;
  if (!topicCache.has(key) && topicCache.size >= MAX_CACHED_TOPICS) {
    const oldest = topicCache.keys().next().value;
    if (oldest !== undefined) topicCache.delete(oldest);
  }
  topicCache.set(key, { ts: Date.now(), posts });
}

export function clearTopicSearchCache(): void {
  topicCache.clear();
}

function postMatchesAnyTag(post: SampledAuthorPost, tagSet: ReadonlySet<string>): boolean {
  for (let i = 0; i < post.tags.length; i++) {
    const t = post.tags[i];
    if (t && t[0] === "t" && typeof t[1] === "string") {
      if (tagSet.has(t[1].trim().replace(/^#+/, "").toLowerCase())) {
        return true;
      }
    }
  }
  if (post.content && post.content.includes("#")) {
    const lower = post.content.toLowerCase();
    for (const tag of tagSet) {
      const idx = lower.indexOf(`#${tag}`);
      if (idx >= 0) {
        const after = lower.charCodeAt(idx + 1 + tag.length);
        const isWordChar =
          (after >= 48 && after <= 57) ||
          (after >= 97 && after <= 122) ||
          after === 95;
        if (!isWordChar) return true;
      }
    }
  }
  return false;
}

export interface TopicPostSearchUpdate {
  tag: string;
  queryTags: string[];
  loading: boolean;
  fromCache: boolean;
  posts: SampledAuthorPost[];
}

/**
 * Worker-friendly progressive `#hashtag` post search that runs cache lookup,
 * `sessionAuthorPostsCache` seeding, and bounded relay fetching without needing
 * the full social-graph pubkey index inside the worker.
 */
export function startTopicPostSearch(
  rawTag: string,
  options: {
    onUpdate: (update: TopicPostSearchUpdate) => void;
    relays?: readonly string[];
    limit?: number;
    timeoutMs?: number;
  }
): () => void {
  const tag = normalizeTopicTag(rawTag);
  const queryTags = expandTopicSearchTags(tag);
  if (!tag || queryTags.length === 0) {
    options.onUpdate({
      tag: "",
      queryTags: [],
      loading: false,
      fromCache: false,
      posts: [],
    });
    return () => {};
  }

  const tagSet = new Set(queryTags);
  const byId = new Map<string, SampledAuthorPost>();
  const addPost = (post: SampledAuthorPost): boolean => {
    if (byId.has(post.id)) return false;
    byId.set(post.id, post);
    return true;
  };

  // 1. Check session topic cache first (0 bytes over network)
  const cachedTopicPosts = getCachedTopicPosts(tag);
  if (cachedTopicPosts) {
    options.onUpdate({
      tag,
      queryTags,
      loading: false,
      fromCache: true,
      posts: cachedTopicPosts,
    });
    return () => {};
  }

  // 2. Seed immediately from already-cached cluster sampled posts (0 bytes, instant hits)
  const authorCache = getCachedAuthorPostsSnapshot();
  for (const posts of authorCache.values()) {
    for (let i = 0; i < posts.length; i++) {
      if (postMatchesAnyTag(posts[i], tagSet)) {
        addPost(posts[i]);
      }
    }
  }

  options.onUpdate({
    tag,
    queryTags,
    loading: true,
    fromCache: false,
    posts: Array.from(byId.values()),
  });

  let cancelled = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let dirtyPosts: SampledAuthorPost[] = [];

  const flushIncremental = () => {
    if (cancelled || dirtyPosts.length === 0) return;
    const batch = dirtyPosts.splice(0);
    options.onUpdate({
      tag,
      queryTags,
      loading: true,
      fromCache: false,
      posts: batch,
    });
  };

  const scheduleFlush = () => {
    if (cancelled || flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushIncremental();
    }, 110);
  };

  const req = fetchTopicHashtagPosts(queryTags, {
    limit: options.limit ?? 180,
    relays: options.relays,
    timeoutMs: options.timeoutMs ?? 3_400,
    onEvent: (post) => {
      if (cancelled) return;
      if (addPost(post)) {
        dirtyPosts.push(post);
        scheduleFlush();
      }
    },
  });

  void req.promise.then((allPosts) => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (cancelled) return;
    rememberTopicPosts(tag, allPosts);
    for (let i = 0; i < allPosts.length; i++) {
      if (addPost(allPosts[i])) {
        dirtyPosts.push(allPosts[i]);
      }
    }
    const finalBatch = dirtyPosts.splice(0);
    options.onUpdate({
      tag,
      queryTags,
      loading: false,
      fromCache: false,
      posts: finalBatch,
    });
  });

  return () => {
    cancelled = true;
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    req.cancel();
  };
}

/**
 * Start a progressive, bandwidth-bounded `#hashtag` topic search across the visible social graph.
 * Returns a cancel function that aborts any in-flight relay subscription immediately.
 */
export function startTopicGraphSearch(
  rawTag: string,
  pubKeyToIndex: ReadonlyMap<string, number>,
  options: {
    onUpdate: (state: TopicSearchState) => void;
    relays?: readonly string[];
    limit?: number;
    timeoutMs?: number;
  }
): () => void {
  const tag = normalizeTopicTag(rawTag);
  const queryTags = expandTopicSearchTags(tag);
  if (!tag || queryTags.length === 0) {
    options.onUpdate({
      tag: "",
      queryTags: [],
      loading: false,
      fromCache: false,
      authors: [],
      matchedIndices: new Set(),
      sparkleIndices: [],
    });
    return () => {};
  }

  const tagSet = new Set(queryTags);
  const bestPostByAuthor = new Map<string, TopicSearchMatch>();
  const matchedIndices = new Set<number>();
  let pendingSparkles: number[] = [];

  const ingestPost = (post: SampledAuthorPost): boolean => {
    const pk = post.pubkey.toLowerCase();
    const idx = pubKeyToIndex.get(pk);
    if (idx === undefined) return false;

    const existing = bestPostByAuthor.get(pk);
    if (!existing) {
      bestPostByAuthor.set(pk, { pubKey: pk, nodeIdx: idx, post });
      matchedIndices.add(idx);
      pendingSparkles.push(idx);
      return true;
    }
    if (post.created_at > existing.post.created_at) {
      bestPostByAuthor.set(pk, { pubKey: pk, nodeIdx: idx, post });
      return true;
    }
    return false;
  };

  const buildSnapshot = (loading: boolean, fromCache: boolean): TopicSearchState => {
    const authors = Array.from(bestPostByAuthor.values()).sort(
      (a, b) => b.post.created_at - a.post.created_at
    );
    const sparkles = pendingSparkles.splice(0);
    return {
      tag,
      queryTags,
      loading,
      fromCache,
      authors,
      matchedIndices: new Set(matchedIndices),
      sparkleIndices: sparkles,
    };
  };

  // 1. Check session topic cache first (0 bytes over network!)
  const cachedTopicPosts = getCachedTopicPosts(tag);
  if (cachedTopicPosts) {
    for (let i = 0; i < cachedTopicPosts.length; i++) {
      ingestPost(cachedTopicPosts[i]);
    }
    options.onUpdate(buildSnapshot(false, true));
    return () => {};
  }

  // 2. Seed immediately from already-cached cluster sampled posts (0 bytes, instant hits!)
  const authorCache = getCachedAuthorPostsSnapshot();
  for (const [pk, posts] of authorCache) {
    if (!pubKeyToIndex.has(pk)) continue;
    for (let i = 0; i < posts.length; i++) {
      if (postMatchesAnyTag(posts[i], tagSet)) {
        ingestPost(posts[i]);
      }
    }
  }

  // Emit initial loading state (with any instant seeded matches)
  options.onUpdate(buildSnapshot(true, false));

  let cancelled = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleFlush = () => {
    if (cancelled || flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (!cancelled) options.onUpdate(buildSnapshot(true, false));
    }, 110);
  };

  const req = fetchTopicHashtagPosts(queryTags, {
    limit: options.limit ?? 180,
    relays: options.relays,
    timeoutMs: options.timeoutMs ?? 3_400,
    onEvent: (post) => {
      if (cancelled) return;
      if (ingestPost(post)) {
        scheduleFlush();
      }
    },
  });

  void req.promise.then((allPosts) => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (cancelled) return;
    rememberTopicPosts(tag, allPosts);
    for (let i = 0; i < allPosts.length; i++) {
      ingestPost(allPosts[i]);
    }
    options.onUpdate(buildSnapshot(false, false));
  });

  return () => {
    cancelled = true;
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    req.cancel();
  };
}
