/// <reference lib="webworker" />

// Dedicated Web Worker for Nostr topic intelligence:
// - Cluster sample post fetching over one persistent nostr-pubsub relay pool + WASM sig verifier
// - Language detection & TF-IDF auto-labeling (zero regex/GC stalls on UI thread)
// - `#hashtag` Topic View search sharing the same session post cache

import {
  createClusterTopicLabelSession,
  type ClusterSampleRequest,
  type ClusterTopicLabel,
  type ClusterTopicLabelSession,
} from "../utils/clusterTopicLabeler";
import {
  closeLiveUserFetcher,
  setDefaultHashtreeIndexEnabled,
  setDefaultLiveRelays,
  type SampledAuthorPost,
} from "../utils/liveNostr";
import { startTopicPostSearch } from "../utils/topicSearch";

export type TopicWorkerIn =
  | { type: "setRelays"; relays: string[]; useHashtreeIndex?: boolean }
  | { type: "startSession"; sessionId: number; updateIntervalMs?: number }
  | { type: "addClusters"; sessionId: number; clusters: ClusterSampleRequest[] }
  | { type: "cancelSession"; sessionId: number }
  | { type: "startSearch"; searchId: number; tag: string; limit?: number; timeoutMs?: number }
  | { type: "cancelSearch"; searchId: number }
  | { type: "shutdown" };

export type TopicWorkerOut =
  | {
      type: "sessionUpdate";
      sessionId: number;
      labels: [number, ClusterTopicLabel][];
      progress: { done: number; total: number };
    }
  | {
      type: "sessionSettled";
      sessionId: number;
      clusterIds: number[];
      labels: [number, ClusterTopicLabel][];
    }
  | {
      type: "sessionDone";
      sessionId: number;
      labels: [number, ClusterTopicLabel][];
    }
  | {
      type: "searchUpdate";
      searchId: number;
      tag: string;
      queryTags: string[];
      loading: boolean;
      fromCache: boolean;
      posts: SampledAuthorPost[];
    };

const sessions = new Map<number, ClusterTopicLabelSession>();
const searches = new Map<number, () => void>();

function post(msg: TopicWorkerOut): void {
  self.postMessage(msg);
}

self.onmessage = (event: MessageEvent<TopicWorkerIn>) => {
  const msg = event.data;
  switch (msg.type) {
    case "setRelays": {
      setDefaultLiveRelays(msg.relays);
      if (typeof msg.useHashtreeIndex === "boolean") {
        setDefaultHashtreeIndexEnabled(msg.useHashtreeIndex);
      }
      break;
    }
    case "startSession": {
      const prev = sessions.get(msg.sessionId);
      if (prev) prev.cancel();
      const sid = msg.sessionId;
      const session = createClusterTopicLabelSession({
        updateIntervalMs: msg.updateIntervalMs,
        onUpdate: (labels, progress) => {
          if (sessions.get(sid) !== session) return;
          post({
            type: "sessionUpdate",
            sessionId: sid,
            labels: Array.from(labels.entries()),
            progress,
          });
        },
        onClustersSettled: (clusterIds, labels) => {
          if (sessions.get(sid) !== session) return;
          post({
            type: "sessionSettled",
            sessionId: sid,
            clusterIds,
            labels: Array.from(labels.entries()),
          });
        },
        onDone: (labels) => {
          if (sessions.get(sid) !== session) return;
          post({
            type: "sessionDone",
            sessionId: sid,
            labels: Array.from(labels.entries()),
          });
        },
      });
      sessions.set(sid, session);
      break;
    }
    case "addClusters": {
      const session = sessions.get(msg.sessionId);
      if (session && msg.clusters.length > 0) {
        session.addClusters(msg.clusters);
      }
      break;
    }
    case "cancelSession": {
      const session = sessions.get(msg.sessionId);
      if (session) {
        sessions.delete(msg.sessionId);
        session.cancel();
      }
      break;
    }
    case "startSearch": {
      const prev = searches.get(msg.searchId);
      if (prev) prev();
      const searchId = msg.searchId;
      let active = true;
      let cancelFn: (() => void) | null = null;
      searches.set(searchId, () => {
        active = false;
        cancelFn?.();
      });
      cancelFn = startTopicPostSearch(msg.tag, {
        limit: msg.limit,
        timeoutMs: msg.timeoutMs,
        onUpdate: (update) => {
          if (!active) return;
          post({
            type: "searchUpdate",
            searchId,
            tag: update.tag,
            queryTags: update.queryTags,
            loading: update.loading,
            fromCache: update.fromCache,
            posts: update.posts,
          });
          if (!update.loading) {
            active = false;
            searches.delete(searchId);
          }
        },
      });
      if (!active) {
        searches.delete(searchId);
      }
      break;
    }
    case "cancelSearch": {
      const cancel = searches.get(msg.searchId);
      if (cancel) {
        searches.delete(msg.searchId);
        cancel();
      }
      break;
    }
    case "shutdown": {
      for (const s of sessions.values()) s.cancel();
      sessions.clear();
      for (const c of searches.values()) c();
      searches.clear();
      void closeLiveUserFetcher().catch(() => {});
      break;
    }
  }
};
