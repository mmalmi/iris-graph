<script lang="ts">
  import type { NostrEvent } from "nostr-pubsub";
  import { untrack } from "svelte";
  import ProfileHoverCard from "./ProfileHoverCard.svelte";
  import {
    HOVER_CARD_OPEN_DELAY_MS,
    createProfileHoverController,
    isHoverCardAnchorVisible,
    registerHoverCardOwner,
    subscribeHoverCapability,
    type HoverCardTarget,
  } from "../utils/hoverCard";
  import { getRouteState, router } from "../utils/router";
  import { graphClient } from "../worker/graphClient";

  const HEX_64 = /^[0-9a-f]{64}$/i;
  const BLOCKING_OVERLAY_SELECTOR =
    '[role="dialog"], [data-testid="note-actions-menu"], [data-testid="profile-share-menu"]';

  interface Props {
    container: HTMLElement | null;
    currentUser: string;
    signedInPubKey?: string | null;
    canWrite?: boolean;
    viewerFollowedSet?: ReadonlySet<string>;
    ready?: boolean;
    graphVersion?: number;
    blocked?: boolean;
    onToggleFollow?: (targetPubKey: string, shouldFollow: boolean) => void;
    onOpenProfile?: (pubKey: string) => void;
    onOpenThread?: (event: NostrEvent) => void;
  }

  let {
    container,
    currentUser,
    signedInPubKey = null,
    canWrite = false,
    viewerFollowedSet = undefined,
    ready = false,
    graphVersion = 0,
    blocked = false,
    onToggleFollow = undefined,
    onOpenProfile = undefined,
    onOpenThread = undefined,
  }: Props = $props();

  let hoverCapable = $state(false);
  let hoverOpen = $state(false);
  let activeHoverCard = $state<HoverCardTarget<HTMLElement> | null>(null);
  let clearPointerTarget: (() => void) | null = null;

  function hasBlockingOverlay(): boolean {
    if (typeof document === "undefined") return false;
    return Boolean(document.querySelector(BLOCKING_OVERLAY_SELECTOR));
  }

  const hoverCardOwner = registerHoverCardOwner(() => {
    clearPointerTarget?.();
    hoverController.close();
  });

  const hoverController = createProfileHoverController<HTMLElement>({
    canOpen: () => hoverCapable && !blocked && !hasBlockingOverlay(),
    getRoute: () => getRouteState().key,
    isAnchorVisible: isHoverCardAnchorVisible,
    onChange: (next) => {
      if (next) {
        hoverCardOwner.claim();
        activeHoverCard = next;
        hoverOpen = true;
      } else {
        hoverOpen = false;
      }
    },
  });

  // Subscribe to fine-pointer hover capability once on mount.
  $effect(() => {
    const unsub = subscribeHoverCapability((capable) => {
      hoverCapable = capable;
      hoverController.syncEnabled();
    });
    return () => {
      unsub();
      clearPointerTarget = null;
      activeHoverCard = null;
      hoverOpen = false;
      hoverController.destroy();
      hoverCardOwner.destroy();
    };
  });

  // Close immediately when a blocking modal opens.
  $effect(() => {
    if (!blocked) return;
    untrack(() => {
      clearPointerTarget?.();
      hoverController.close();
    });
  });

  // Close any open hovercard whenever the route changes.
  $effect(() => {
    void $router.key;
    untrack(() => {
      clearPointerTarget?.();
      hoverController.close();
    });
  });

  // Delegate hover and keyboard-focus triggers inside the app container.
  $effect(() => {
    const node = container;
    if (!node) return;

    let pointerTarget: HTMLElement | null = null;
    clearPointerTarget = () => {
      pointerTarget = null;
    };

    const resolveTarget = (
      raw: EventTarget | null
    ): { anchor: HTMLElement; pubkey: string; groupId?: string } | null => {
      const anchor =
        raw instanceof Element
          ? raw.closest<HTMLElement>("[data-hover-card-target][data-hover-card-pubkey]")
          : null;
      if (
        !anchor ||
        !node.contains(anchor) ||
        anchor.closest('[data-testid="profile-hover-card"], [data-hover-card-ignore], [hidden]')
      ) {
        return null;
      }
      const rawPk = anchor.dataset.hoverCardPubkey?.trim();
      if (!rawPk || !HEX_64.test(rawPk)) {
        return null;
      }
      const groupId = anchor.dataset.hoverCardGroup || undefined;
      return { anchor, pubkey: rawPk.toLowerCase(), groupId };
    };

    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      const next = resolveTarget(event.target);
      if (next?.anchor === pointerTarget) return;
      pointerTarget = next?.anchor ?? null;
      if (next) {
        graphClient.prefetchProfileSummary(next.pubkey);
        hoverController.enterTarget(
          next.anchor,
          next.pubkey,
          HOVER_CARD_OPEN_DELAY_MS,
          next.groupId
        );
      } else {
        hoverController.leaveTarget();
      }
    };

    const onPointerLeave = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      pointerTarget = null;
      hoverController.leaveTarget();
    };

    const onFocusIn = (event: FocusEvent) => {
      const next = resolveTarget(event.target);
      if (!next || !next.anchor.matches(":focus-visible")) return;
      graphClient.prefetchProfileSummary(next.pubkey);
      hoverController.focusTarget(next.anchor, next.pubkey, next.groupId);
    };

    const onFocusOut = (event: FocusEvent) => {
      if (
        event.relatedTarget instanceof Element &&
        event.relatedTarget.closest('[data-testid="profile-hover-card"]')
      ) {
        return;
      }
      const next = resolveTarget(event.relatedTarget);
      if (!next) {
        hoverController.blurTarget();
      }
    };

    const onClickCapture = (event: MouseEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest('[data-testid="profile-hover-card"]')
      ) {
        return;
      }
      pointerTarget = null;
      hoverController.close();
    };

    node.addEventListener("pointerover", onPointerOver);
    node.addEventListener("pointerleave", onPointerLeave);
    node.addEventListener("focusin", onFocusIn);
    node.addEventListener("focusout", onFocusOut);
    node.addEventListener("click", onClickCapture, true);
    return () => {
      clearPointerTarget = null;
      node.removeEventListener("pointerover", onPointerOver);
      node.removeEventListener("pointerleave", onPointerLeave);
      node.removeEventListener("focusin", onFocusIn);
      node.removeEventListener("focusout", onFocusOut);
      node.removeEventListener("click", onClickCapture, true);
    };
  });
</script>

{#if hoverOpen && activeHoverCard}
  {#key activeHoverCard}
    <ProfileHoverCard
      anchor={activeHoverCard.anchor}
      pubKey={activeHoverCard.pubkey}
      {currentUser}
      {signedInPubKey}
      {canWrite}
      following={viewerFollowedSet?.has(activeHoverCard.pubkey) ?? false}
      {ready}
      {graphVersion}
      {onToggleFollow}
      {onOpenProfile}
      {onOpenThread}
      onPointerEnter={() => {
        clearPointerTarget?.();
        hoverController.enterCard();
      }}
      onPointerLeave={() => hoverController.leaveCard()}
      onClose={() => hoverController.close({ suppressFocusAnchor: activeHoverCard?.anchor })}
    />
  {/key}
{/if}
