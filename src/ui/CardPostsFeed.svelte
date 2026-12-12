<script lang="ts">
  import type { NostrEvent } from "nostr-pubsub";
  import MediaModal from "./MediaModal.svelte";
  import UserPostsFeed from "./UserPostsFeed.svelte";
  import ZapModal, { type ZapModalTarget } from "./ZapModal.svelte";
  import type { MediaModalItem } from "../utils/mediaModal";
  import type { PostAuthorMeta } from "../utils/noteEngagementCache";

  interface Props {
    mode: "cluster" | "topic";
    authors?: readonly string[];
    topicTag?: string;
    feedKey: string;
    resetKey: string;
    authorHints?: ReadonlyMap<string, PostAuthorMeta>;
    active?: boolean;
    currentUser?: string;
    signedInPubKey?: string | null;
    canWrite?: boolean;
    viewerFollowedSet?: ReadonlySet<string>;
    viewerMutedSet?: ReadonlySet<string>;
    onToggleFollow?: (targetPubKey: string, shouldFollow: boolean) => void;
    onToggleMute?: (targetPubKey: string, shouldMute: boolean) => void;
    onLikePost?: (
      target: NostrEvent,
      content?: string,
      emojiTag?: string[]
    ) => Promise<NostrEvent | null>;
    onRepostPost?: (target: NostrEvent) => Promise<NostrEvent | null>;
    onReplyPost?: (target: NostrEvent, content: string) => Promise<NostrEvent | null>;
    onOpenThread?: (event: NostrEvent) => void;
    onRequireSignIn?: () => void;
  }

  let {
    mode,
    authors = undefined,
    topicTag = "",
    feedKey,
    resetKey,
    authorHints = undefined,
    active = true,
    currentUser = "",
    signedInPubKey = null,
    canWrite = false,
    viewerFollowedSet = undefined,
    viewerMutedSet = undefined,
    onToggleFollow = undefined,
    onToggleMute = undefined,
    onLikePost = undefined,
    onRepostPost = undefined,
    onReplyPost = undefined,
    onOpenThread = undefined,
    onRequireSignIn = undefined,
  }: Props = $props();

  let mediaModal = $state<{ items: MediaModalItem[]; index: number } | null>(null);
  let zapTarget = $state<ZapModalTarget | null>(null);
  let lastPaidZap = $state<{ noteId: string; amountSats: number; seq: number } | null>(null);

  $effect(() => {
    void resetKey;
    mediaModal = null;
    zapTarget = null;
  });

  function handleOpenMedia(items: MediaModalItem[], index: number) {
    if (items.length === 0) return;
    mediaModal = { items, index };
  }

  function handleCloseMedia() {
    mediaModal = null;
  }

  function handleMediaIndexChange(index: number) {
    if (mediaModal) mediaModal = { ...mediaModal, index };
  }

  function handleOpenZap(target: ZapModalTarget) {
    zapTarget = target;
  }

  function handleCloseZap() {
    zapTarget = null;
  }

  function handleZapPaid(amountSats: number, paidTarget: ZapModalTarget) {
    if (paidTarget.targetEvent?.id) {
      const noteId = paidTarget.targetEvent.id.toLowerCase();
      lastPaidZap = {
        noteId,
        amountSats,
        seq: (lastPaidZap?.seq ?? 0) + 1,
      };
    }
  }
</script>

<UserPostsFeed
  {mode}
  {authors}
  {topicTag}
  {feedKey}
  {authorHints}
  {active}
  viewerPubKey={signedInPubKey ?? currentUser}
  {signedInPubKey}
  {canWrite}
  {viewerFollowedSet}
  {viewerMutedSet}
  {onToggleFollow}
  {onToggleMute}
  {onLikePost}
  {onRepostPost}
  {onReplyPost}
  onOpenMedia={handleOpenMedia}
  onOpenZap={handleOpenZap}
  {onOpenThread}
  {lastPaidZap}
  {onRequireSignIn}
/>

<MediaModal
  open={mediaModal !== null}
  items={mediaModal?.items ?? []}
  index={mediaModal?.index ?? 0}
  onClose={handleCloseMedia}
  onIndexChange={handleMediaIndexChange}
  {onOpenThread}
/>

<ZapModal
  open={zapTarget !== null}
  target={zapTarget}
  onClose={handleCloseZap}
  onPaid={handleZapPaid}
/>
