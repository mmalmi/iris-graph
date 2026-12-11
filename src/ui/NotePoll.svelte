<script lang="ts">
  import { untrack } from "svelte";
  import type { NostrEvent } from "nostr-pubsub";
  import { parsePollEvent, tallyPollResponses, type PollTally } from "@iris/nostr-content/polls";
  import PollCard from "@iris/svelte-ui/PollCard.svelte";
  import {
    ensurePollResponsesLoaded,
    getCachedPollResponses,
    publishPollVote,
    subscribePollResponses,
    tallySocialGraphPollResponses,
  } from "../utils/pollResponses";
  import { appSettings, graphStatus } from "../utils/stores";

  interface Props {
    event: NostrEvent;
    viewerPubKey?: string | null;
    canWrite?: boolean;
    compact?: boolean;
    active?: boolean;
    onRequireSignIn?: () => void;
  }

  let {
    event,
    viewerPubKey = null,
    canWrite = false,
    compact = false,
    active = true,
    onRequireSignIn = undefined,
  }: Props = $props();

  const poll = $derived(parsePollEvent(event));
  const graphScopeKey = $derived(
    `${$graphStatus.ready ? 1 : 0}:${$graphStatus.version}:${$graphStatus.root.toLowerCase()}:${$appSettings.showOvermuted ? 1 : 0}`
  );

  let version = $state(0);
  let tally = $state<PollTally | null>(null);
  let voting = $state(false);
  let error = $state("");

  $effect(() => {
    const activePoll = poll;
    if (!activePoll) {
      tally = null;
      return;
    }
    const unsub = subscribePollResponses((changedPollId) => {
      if (changedPollId === activePoll.id) {
        version += 1;
      }
    });
    if (active) {
      void ensurePollResponsesLoaded(activePoll.id);
    }
    return unsub;
  });

  $effect(() => {
    const activePoll = poll;
    const viewer = viewerPubKey;
    void version;
    void graphScopeKey;
    if (!activePoll) {
      tally = null;
      return;
    }
    let cancelled = false;
    const cached = getCachedPollResponses(activePoll.id);
    const currentTally = untrack(() => tally);
    if (!currentTally || currentTally.pollId !== activePoll.id) {
      tally = tallyPollResponses(activePoll, [], {
        viewerPubkey: viewer,
        allowViewerVote: true,
        isAllowedVoter: () => false,
      });
    }
    void tallySocialGraphPollResponses(activePoll, cached, viewer)
      .then((next) => {
        if (!cancelled) {
          tally = next;
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  });

  async function handleVote(optionIds: string[]): Promise<void> {
    if (!poll || voting) return;
    if (!canWrite) {
      onRequireSignIn?.();
      return;
    }
    voting = true;
    error = "";
    try {
      await publishPollVote(poll, optionIds);
      version += 1;
    } catch (err) {
      error = err instanceof Error ? err.message : "Could not publish your vote.";
    } finally {
      voting = false;
    }
  }
</script>

{#if poll && tally}
  <div class="graph-note-poll" data-note-no-thread-nav data-testid="note-poll">
    <PollCard
      {poll}
      {tally}
      canVote={canWrite}
      {voting}
      {error}
      {compact}
      onVote={canWrite ? handleVote : undefined}
    />
  </div>
{/if}

<style>
  .graph-note-poll {
    --iris-poll-bg: rgba(30, 41, 59, 0.52);
    --iris-poll-hover-bg: rgba(51, 65, 85, 0.68);
    --iris-poll-border: rgba(148, 163, 184, 0.24);
    --iris-poll-hover-border: rgba(167, 139, 250, 0.5);
    --iris-poll-accent: #8b5cf6;
    --iris-poll-bar-bg: rgba(148, 163, 184, 0.16);
    --iris-poll-bar-selected-bg: rgba(139, 92, 246, 0.28);
    --iris-poll-muted: rgba(203, 213, 225, 0.72);
    --iris-poll-text: #f1f5f9;
  }
</style>
