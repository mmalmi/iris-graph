import type { NostrEvent } from "nostr-pubsub";
import {
  POLL_RESPONSE_KIND,
  buildPollResponseEventDraft,
  parsePollResponseEvent,
  tallyPollResponses,
  type ParsedPoll,
  type PollTally,
} from "@iris/nostr-content/polls";
import { authStore, canWriteAccount, signAccountEvent } from "./auth";
import { fetchNoteEngagementEvents, publishSignedEvent } from "./liveNostr";

const MAX_CACHED_POLLS = 200;
const MAX_RESPONSES_PER_POLL = 600;
const POLL_REFRESH_TTL_MS = 60_000;

const responsesByPoll = new Map<string, Map<string, NostrEvent>>();
const lastFetchedAt = new Map<string, number>();
const inflightFetches = new Map<string, Promise<void>>();
const listeners = new Set<(pollId: string) => void>();

function notify(pollId: string): void {
  for (const listener of listeners) {
    listener(pollId);
  }
}

export function subscribePollResponses(listener: (pollId: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCachedPollResponses(pollId: string): NostrEvent[] {
  const bucket = responsesByPoll.get(pollId.toLowerCase());
  return bucket ? Array.from(bucket.values()) : [];
}

export function upsertPollResponses(pollId: string, events: readonly NostrEvent[]): boolean {
  const id = pollId.toLowerCase();
  let bucket = responsesByPoll.get(id);
  let changed = false;
  for (const event of events) {
    const parsed = parsePollResponseEvent(event);
    if (!parsed || parsed.pollId !== id) continue;
    if (!bucket) {
      if (responsesByPoll.size >= MAX_CACHED_POLLS) {
        const oldest = responsesByPoll.keys().next().value;
        if (oldest !== undefined) responsesByPoll.delete(oldest);
      }
      bucket = new Map();
      responsesByPoll.set(id, bucket);
    }
    const eventId = event.id.toLowerCase();
    if (!bucket.has(eventId) && bucket.size < MAX_RESPONSES_PER_POLL) {
      bucket.set(eventId, {
        ...event,
        id: eventId,
        pubkey: event.pubkey.toLowerCase(),
      });
      changed = true;
    }
  }
  if (changed) {
    notify(id);
  }
  return changed;
}

export function ensurePollResponsesLoaded(
  pollId: string,
  options?: { force?: boolean }
): Promise<void> {
  const id = pollId.toLowerCase();
  const inflight = inflightFetches.get(id);
  if (inflight) return inflight;
  const now = Date.now();
  if (!options?.force && now - (lastFetchedAt.get(id) ?? 0) < POLL_REFRESH_TTL_MS) {
    return Promise.resolve();
  }
  lastFetchedAt.set(id, now);
  const query = fetchNoteEngagementEvents([id], {
    kinds: [POLL_RESPONSE_KIND],
    limit: 400,
    onUpdate: (events) => {
      upsertPollResponses(id, events);
    },
  });
  const request = query.promise
    .then((events) => {
      upsertPollResponses(id, events);
    })
    .catch(() => undefined)
    .finally(() => {
      if (inflightFetches.get(id) === request) {
        inflightFetches.delete(id);
      }
    });
  inflightFetches.set(id, request);
  return request;
}

/**
 * Tally NIP-88 poll responses using iris-graph's social-graph membership and
 * non-overmuted filter (`graphClient.filterSocialGraphPubKeys`).
 */
export async function tallySocialGraphPollResponses(
  poll: ParsedPoll,
  responses: readonly NostrEvent[],
  viewerPubKey: string | null,
  filterPubKeys?: (pubKeys: readonly string[]) => Promise<Set<string>>,
  nowSec?: number
): Promise<PollTally> {
  if (responses.length === 0) {
    return tallyPollResponses(poll, [], {
      nowSec,
      viewerPubkey: viewerPubKey,
      allowViewerVote: true,
      isAllowedVoter: () => false,
    });
  }
  const voterPubKeys: string[] = [];
  for (const event of responses) {
    if (event.kind === POLL_RESPONSE_KIND && event.pubkey) {
      voterPubKeys.push(event.pubkey.toLowerCase());
    }
  }
  const allowed = filterPubKeys
    ? await filterPubKeys(voterPubKeys)
    : await (await import("../worker/graphClient")).graphClient.filterSocialGraphPubKeys(voterPubKeys);
  return tallyPollResponses(poll, responses, {
    nowSec,
    viewerPubkey: viewerPubKey,
    allowViewerVote: true,
    isAllowedVoter: (pubkey) => allowed.has(pubkey),
  });
}

export async function publishPollVote(
  poll: ParsedPoll,
  optionIds: readonly string[]
): Promise<NostrEvent> {
  const snapshot = authStore.getSnapshot();
  const account = snapshot.activeAccount;
  if (!account || !canWriteAccount(account, snapshot.extensionPending)) {
    throw new Error("Sign in with a writable account to vote.");
  }
  const template = buildPollResponseEventDraft(poll, optionIds);
  const signed = await signAccountEvent(account, template);
  upsertPollResponses(poll.id, [signed]);
  await publishSignedEvent(signed);
  return signed;
}
