// Thin main-thread client for `topicWorker.ts` — keeps all Nostr topic sampling,
// WASM signature verification, language/TF-IDF extraction, and `#hashtag` relay searches
// off the UI thread with automatic main-thread fallback when Web Workers are unavailable.

import {
  createClusterTopicLabelSession,
  type ClusterSampleRequest,
  type ClusterTopicLabel,
  type ClusterTopicLabelSession,
} from "../utils/clusterTopicLabeler";
import type { SampledAuthorPost } from "../utils/liveNostr";
import { settingsStore } from "../utils/settings";
import {
  startTopicGraphSearch,
  type TopicSearchMatch,
  type TopicSearchState,
} from "../utils/topicSearch";
import type { TopicWorkerIn, TopicWorkerOut } from "./topicWorker";

interface SessionHandlers {
  onUpdate: (labels: Map<number, ClusterTopicLabel>, progress: { done: number; total: number }) => void;
  onClustersSettled?: (clusterIds: number[], labels: Map<number, ClusterTopicLabel>) => void;
  onDone?: (labels: Map<number, ClusterTopicLabel>) => void;
}

type SearchHandler = (msg: Extract<TopicWorkerOut, { type: "searchUpdate" }>) => void;

class TopicWorkerClient {
  private worker: Worker | null = null;
  private workerFailed = false;
  private nextId = 1;
  private sessions = new Map<number, SessionHandlers>();
  private searches = new Map<number, SearchHandler>();
  private lastRelaysKey = "";
  private unsubSettings: (() => void) | null = null;

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
    if (this.workerFailed || typeof Worker === "undefined") return null;
    try {
      const w = new Worker(new URL("./topicWorker.ts", import.meta.url), { type: "module" });
      w.onmessage = (event: MessageEvent<TopicWorkerOut>) => this.handleMessage(event.data);
      w.onerror = () => {
        this.workerFailed = true;
        this.worker = null;
      };
      this.worker = w;
      this.syncRelays();
      if (!this.unsubSettings) {
        this.unsubSettings = settingsStore.subscribe(() => this.syncRelays());
      }
      return w;
    } catch {
      this.workerFailed = true;
      return null;
    }
  }

  private post(msg: TopicWorkerIn): boolean {
    const w = this.ensureWorker();
    if (!w) return false;
    w.postMessage(msg);
    return true;
  }

  private syncRelays(): void {
    if (!this.worker) return;
    const relays = settingsStore.getActiveRelays();
    const useHashtreeIndex = settingsStore.getState().useHashtreeIndex;
    const key = `${useHashtreeIndex ? 1 : 0}|${relays.join(",")}`;
    if (key === this.lastRelaysKey) return;
    this.lastRelaysKey = key;
    this.worker.postMessage({
      type: "setRelays",
      relays,
      useHashtreeIndex,
    } satisfies TopicWorkerIn);
  }

  private handleMessage(msg: TopicWorkerOut): void {
    switch (msg.type) {
      case "sessionUpdate": {
        const h = this.sessions.get(msg.sessionId);
        if (h) h.onUpdate(new Map(msg.labels), msg.progress);
        break;
      }
      case "sessionSettled": {
        const h = this.sessions.get(msg.sessionId);
        if (h) h.onClustersSettled?.(msg.clusterIds, new Map(msg.labels));
        break;
      }
      case "sessionDone": {
        const h = this.sessions.get(msg.sessionId);
        if (h) h.onDone?.(new Map(msg.labels));
        break;
      }
      case "searchUpdate": {
        const h = this.searches.get(msg.searchId);
        if (h) {
          h(msg);
          if (!msg.loading) {
            this.searches.delete(msg.searchId);
          }
        }
        break;
      }
    }
  }

  createSession(options: SessionHandlers & { updateIntervalMs?: number }): ClusterTopicLabelSession {
    const noRelaysHashtree =
      settingsStore.getActiveRelays().length === 0 && settingsStore.getState().useHashtreeIndex;
    const w = noRelaysHashtree ? null : this.ensureWorker();
    if (!w) {
      return createClusterTopicLabelSession(options);
    }
    const sessionId = this.nextId++;
    this.sessions.set(sessionId, options);
    this.post({
      type: "startSession",
      sessionId,
      updateIntervalMs: options.updateIntervalMs,
    });
    return {
      addClusters: (extraClusters: readonly ClusterSampleRequest[]) => {
        if (!this.sessions.has(sessionId) || extraClusters.length === 0) return;
        this.post({
          type: "addClusters",
          sessionId,
          clusters: extraClusters.map((c) => ({
            clusterId: c.clusterId,
            size: c.size,
            authors: [...c.authors],
          })),
        });
      },
      cancel: () => {
        if (!this.sessions.delete(sessionId)) return;
        this.post({ type: "cancelSession", sessionId });
      },
    };
  }

  startTopicSearch(
    rawTag: string,
    pubKeyToIndex: ReadonlyMap<string, number>,
    options: {
      onUpdate: (state: TopicSearchState) => void;
      limit?: number;
      timeoutMs?: number;
    }
  ): () => void {
    const noRelaysHashtree =
      settingsStore.getActiveRelays().length === 0 && settingsStore.getState().useHashtreeIndex;
    const w = noRelaysHashtree ? null : this.ensureWorker();
    if (!w) {
      return startTopicGraphSearch(rawTag, pubKeyToIndex, options);
    }

    const searchId = this.nextId++;
    const bestPostByAuthor = new Map<string, TopicSearchMatch>();
    const matchedIndices = new Set<number>();

    const ingestBatch = (posts: readonly SampledAuthorPost[]): number[] => {
      const sparkles: number[] = [];
      for (let i = 0; i < posts.length; i++) {
        const post = posts[i];
        const pk = post.pubkey.toLowerCase();
        const idx = pubKeyToIndex.get(pk);
        if (idx === undefined) continue;
        const existing = bestPostByAuthor.get(pk);
        if (!existing) {
          bestPostByAuthor.set(pk, { pubKey: pk, nodeIdx: idx, post });
          matchedIndices.add(idx);
          sparkles.push(idx);
        } else if (post.created_at > existing.post.created_at) {
          bestPostByAuthor.set(pk, { pubKey: pk, nodeIdx: idx, post });
        }
      }
      return sparkles;
    };

    this.searches.set(searchId, (msg) => {
      const sparkles = ingestBatch(msg.posts);
      const authors = Array.from(bestPostByAuthor.values()).sort(
        (a, b) => b.post.created_at - a.post.created_at
      );
      options.onUpdate({
        tag: msg.tag,
        queryTags: msg.queryTags,
        loading: msg.loading,
        fromCache: msg.fromCache,
        authors,
        matchedIndices: new Set(matchedIndices),
        sparkleIndices: sparkles,
      });
    });

    this.post({
      type: "startSearch",
      searchId,
      tag: rawTag,
      limit: options.limit,
      timeoutMs: options.timeoutMs,
    });

    return () => {
      if (!this.searches.delete(searchId)) return;
      this.post({ type: "cancelSearch", searchId });
    };
  }
}

const topicClient = new TopicWorkerClient();

export function createTopicLabelSession(
  options: SessionHandlers & { updateIntervalMs?: number }
): ClusterTopicLabelSession {
  return topicClient.createSession(options);
}

export function startTopicSearch(
  rawTag: string,
  pubKeyToIndex: ReadonlyMap<string, number>,
  options: {
    onUpdate: (state: TopicSearchState) => void;
    limit?: number;
    timeoutMs?: number;
  }
): () => void {
  return topicClient.startTopicSearch(rawTag, pubKeyToIndex, options);
}
