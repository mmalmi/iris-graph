<script lang="ts">
  import * as nip19 from "nostr-tools/nip19";
  import type { NostrEvent } from "nostr-pubsub";
  import { copyToClipboard } from "@iris/svelte-ui/clipboard";
  import { portal } from "../utils/infiniteScroll";
  import { publishSignedEvent } from "../utils/liveNostr";
  import { authState } from "../utils/stores";
  import ReportPostModal from "./ReportPostModal.svelte";

  const MENU_WIDTH = 224;
  const MENU_ITEM =
    "flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-slate-200 hover:bg-slate-800/80 hover:text-white transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default";

  interface Props {
    event: NostrEvent;
    irisUrl: string;
    authorLabel?: string;
    signedInPubKey?: string | null;
    canWrite?: boolean;
    following?: boolean;
    muted?: boolean;
    active?: boolean;
    onToggleFollow?: ((targetPubKey: string, shouldFollow: boolean) => void) | null;
    onToggleMute?: ((targetPubKey: string, shouldMute: boolean) => void) | null;
    onRequireSignIn?: (() => void) | null;
  }

  let {
    event,
    irisUrl,
    authorLabel = "",
    signedInPubKey = null,
    canWrite = false,
    following = false,
    muted = false,
    active = true,
    onToggleFollow = null,
    onToggleMute = null,
    onRequireSignIn = null,
  }: Props = $props();

  let menuOpen = $state(false);
  let menuPos = $state<{ top: number; left: number }>({ top: 0, left: 0 });
  let rawOpen = $state(false);
  let rawCopied = $state(false);
  let reportAccountPubkey = $state<string | null>(null);
  let muteConfirmOpen = $state(false);
  let rebroadcastPending = $state(false);
  let feedbackState = $state<"idle" | "copied" | "rebroadcast" | "error">("idle");

  let triggerEl = $state<HTMLButtonElement | null>(null);
  let menuEl = $state<HTMLDivElement | null>(null);
  let rawDialogEl = $state<HTMLDivElement | null>(null);
  let muteDialogEl = $state<HTMLDivElement | null>(null);

  let feedbackTimer: ReturnType<typeof setTimeout> | null = null;
  let rawCopiedTimer: ReturnType<typeof setTimeout> | null = null;

  const activeAccount = $derived($authState.activeAccount);
  const normalizedSignedIn = $derived(
    (signedInPubKey ?? activeAccount?.pubkey)?.toLowerCase() ?? null
  );
  const authorPubKey = $derived(event.pubkey.toLowerCase());
  const isOwnPost = $derived(Boolean(normalizedSignedIn && normalizedSignedIn === authorPubKey));
  const canModerateAuthor = $derived(
    Boolean(activeAccount && normalizedSignedIn && !isOwnPost && canWrite)
  );
  const followAction = $derived(canModerateAuthor ? onToggleFollow : null);
  const muteAction = $derived(canModerateAuthor ? onToggleMute : null);
  const showReportItem = $derived(
    !isOwnPost && Boolean(canModerateAuthor || onRequireSignIn)
  );
  const authorHandle = $derived(`@${authorLabel || "this user"}`.replace(/^@@/, "@"));

  const noteBech32 = $derived.by(() => {
    const id = event.id.trim().toLowerCase();
    try {
      return nip19.noteEncode(id);
    } catch {
      return id;
    }
  });

  const postShareUrl = $derived.by(() => {
    const base = import.meta.env.BASE_URL || "/";
    if (typeof window === "undefined") return `https://graph.iris.to/${noteBech32}`;
    return new URL(`${base.replace(/\/?$/, "/")}${noteBech32}`, window.location.origin).toString();
  });

  const rawJson = $derived(rawOpen ? JSON.stringify(event, null, 2) : "");

  // Close transient overlays when switching accounts or hiding the parent card in stack.
  $effect(() => {
    if (reportAccountPubkey && reportAccountPubkey !== activeAccount?.pubkey) {
      reportAccountPubkey = null;
    }
  });

  $effect(() => {
    if (!muteAction) {
      muteConfirmOpen = false;
    }
  });

  $effect(() => {
    if (!active) {
      menuOpen = false;
      rawOpen = false;
      reportAccountPubkey = null;
      muteConfirmOpen = false;
    }
  });

  $effect(() => {
    return () => {
      if (feedbackTimer) clearTimeout(feedbackTimer);
      if (rawCopiedTimer) clearTimeout(rawCopiedTimer);
    };
  });

  function showFeedback(kind: "copied" | "rebroadcast" | "error") {
    feedbackState = kind;
    if (feedbackTimer) clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(() => {
      feedbackState = "idle";
    }, 1800);
  }

  function updateMenuPosition() {
    if (!triggerEl || typeof window === "undefined") return;
    const rect = triggerEl.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      menuOpen = false;
      return;
    }
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      menuOpen = false;
      return;
    }
    const measuredWidth = menuEl?.offsetWidth || MENU_WIDTH;
    const measuredHeight = menuEl?.offsetHeight || 280;
    const left = Math.max(
      8,
      Math.min(Math.round(rect.right - measuredWidth), window.innerWidth - measuredWidth - 8)
    );
    const below = Math.round(rect.bottom + 6);
    const fitsBelow = below + measuredHeight <= window.innerHeight - 8;
    const above = Math.round(rect.top - measuredHeight - 6);
    const top = fitsBelow
      ? below
      : above >= 8
        ? above
        : Math.max(8, window.innerHeight - measuredHeight - 8);
    menuPos = { top, left };
  }

  // Keep menu anchored & dismiss cleanly on outside pointerdown or Escape.
  $effect(() => {
    if (!menuOpen) return;
    updateMenuPosition();
    const raf = requestAnimationFrame(() => updateMenuPosition());

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if ((triggerEl && triggerEl.contains(target)) || (menuEl && menuEl.contains(target))) {
        return;
      }
      menuOpen = false;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        menuOpen = false;
        triggerEl?.focus({ preventScroll: true });
      }
    };
    const onScroll = (e: Event) => {
      const target = e.target;
      if (menuEl && target instanceof Node && menuEl.contains(target)) {
        return;
      }
      updateMenuPosition();
    };
    const onResize = () => updateMenuPosition();

    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  });

  // Focus & capture-phase Escape for Raw event modal.
  $effect(() => {
    if (!rawOpen) return;
    const prevFocused =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const raf = requestAnimationFrame(() => {
      rawDialogEl?.focus({ preventScroll: true });
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        rawOpen = false;
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKeyDown, true);
      if (prevFocused && prevFocused.isConnected) {
        prevFocused.focus({ preventScroll: true });
      }
    };
  });

  // Focus & capture-phase Escape for Mute confirm modal.
  $effect(() => {
    if (!muteConfirmOpen) return;
    const prevFocused =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const raf = requestAnimationFrame(() => {
      muteDialogEl?.focus({ preventScroll: true });
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        muteConfirmOpen = false;
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKeyDown, true);
      if (prevFocused && prevFocused.isConnected) {
        prevFocused.focus({ preventScroll: true });
      }
    };
  });

  function toggleMenu(e: MouseEvent) {
    e.stopPropagation();
    menuOpen = !menuOpen;
  }

  async function handleCopyLink() {
    menuOpen = false;
    const res = await copyToClipboard(postShareUrl);
    showFeedback(res === "copied" ? "copied" : "error");
  }

  async function handleCopyEventId() {
    menuOpen = false;
    const res = await copyToClipboard(noteBech32);
    showFeedback(res === "copied" ? "copied" : "error");
  }

  async function handleRebroadcast() {
    if (rebroadcastPending) return;
    menuOpen = false;
    rebroadcastPending = true;
    try {
      const result = await publishSignedEvent(event);
      showFeedback(result.accepted ? "rebroadcast" : "error");
    } catch {
      showFeedback("error");
    } finally {
      rebroadcastPending = false;
    }
  }

  function handleShowRaw() {
    menuOpen = false;
    rawCopied = false;
    rawOpen = true;
  }

  async function handleCopyRawJson() {
    const res = await copyToClipboard(rawJson);
    if (res === "copied") {
      rawCopied = true;
      if (rawCopiedTimer) clearTimeout(rawCopiedTimer);
      rawCopiedTimer = setTimeout(() => {
        rawCopied = false;
      }, 1600);
    }
  }

  function handleFollowClick() {
    menuOpen = false;
    followAction?.(authorPubKey, !following);
  }

  function handleMuteClick() {
    menuOpen = false;
    if (muted) {
      muteAction?.(authorPubKey, false);
    } else {
      muteConfirmOpen = true;
    }
  }

  function handleReportClick() {
    menuOpen = false;
    if (canModerateAuthor && activeAccount) {
      reportAccountPubkey = activeAccount.pubkey;
    } else {
      onRequireSignIn?.();
    }
  }
</script>

<button
  bind:this={triggerEl}
  type="button"
  data-testid="note-actions-button"
  data-note-no-thread-nav
  aria-label={feedbackState === "copied"
    ? "Copied"
    : feedbackState === "rebroadcast"
      ? "Rebroadcast sent"
      : "Post actions"}
  aria-haspopup="menu"
  aria-expanded={menuOpen}
  title={feedbackState === "copied"
    ? "Copied"
    : feedbackState === "rebroadcast"
      ? "Rebroadcast sent"
      : "Post actions"}
  onclick={toggleMenu}
  class={`inline-flex items-center justify-center w-6 h-6 -mr-1 rounded-full transition-colors cursor-pointer shrink-0 ${
    menuOpen
      ? "bg-slate-800/90 text-white"
      : feedbackState === "copied" || feedbackState === "rebroadcast"
        ? "text-emerald-400"
        : feedbackState === "error"
          ? "text-rose-400"
          : "text-slate-500 hover:text-slate-200 hover:bg-slate-800/75"
  }`}
>
  {#if feedbackState === "copied" || feedbackState === "rebroadcast"}
    <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5" aria-hidden="true">
      <path
        fill-rule="evenodd"
        d="M16.704 5.29a1 1 0 0 1 0 1.42l-7.5 7.5a1 1 0 0 1-1.414 0l-3.5-3.5a1 1 0 1 1 1.414-1.42L8.5 12.086l6.79-6.796a1 1 0 0 1 1.414 0Z"
        clip-rule="evenodd"
      />
    </svg>
  {:else}
    <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5" aria-hidden="true">
      <path
        d="M3 10a1.5 1.5 0 1 1 3 0 1.5 1.5 0 0 1-3 0ZM8.5 10a1.5 1.5 0 1 1 3 0 1.5 1.5 0 0 1-3 0ZM15.5 8.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z"
      />
    </svg>
  {/if}
</button>

{#if menuOpen}
  <div
    use:portal
    bind:this={menuEl}
    role="menu"
    aria-label="Post actions"
    data-testid="note-actions-menu"
    data-note-no-thread-nav
    style={`top:${menuPos.top}px;left:${menuPos.left}px;width:${MENU_WIDTH}px`}
    class="fixed z-50 max-h-[calc(100dvh-16px)] overflow-y-auto rounded-2xl border glass-popover p-1.5 flex flex-col gap-0.5 text-slate-100 select-none"
  >
    <a
      href={irisUrl}
      target="_blank"
      rel="noopener noreferrer"
      role="menuitem"
      data-testid="note-actions-open-iris"
      onclick={() => {
        menuOpen = false;
      }}
      class={MENU_ITEM}
    >
      <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4 shrink-0 text-slate-400" aria-hidden="true">
        <path
          fill-rule="evenodd"
          d="M5.22 14.78a.75.75 0 0 0 1.06 0l7.22-7.22v5.69a.75.75 0 0 0 1.5 0v-7.5a.75.75 0 0 0-.75-.75h-7.5a.75.75 0 0 0 0 1.5h5.69l-7.22 7.22a.75.75 0 0 0 0 1.06Z"
          clip-rule="evenodd"
        />
      </svg>
      <span class="min-w-0 truncate">Open in Iris</span>
    </a>

    {#if followAction}
      <button
        type="button"
        role="menuitem"
        data-testid="note-actions-toggle-follow"
        onclick={handleFollowClick}
        class={MENU_ITEM}
      >
        {#if following}
          <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4 shrink-0 text-slate-400" aria-hidden="true">
            <path d="M10 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM3.465 14.493a1.23 1.23 0 0 0 .41 1.412A9.957 9.957 0 0 0 10 18c2.31 0 4.438-.784 6.131-2.1.43-.333.604-.903.408-1.41a7.002 7.002 0 0 0-13.074.003Z" />
          </svg>
        {:else}
          <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4 shrink-0 text-slate-400" aria-hidden="true">
            <path d="M11 5a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM2.615 16.428a1.224 1.224 0 0 1-.569-1.175 6.002 6.002 0 0 1 11.908 0c.058.467-.172.92-.57 1.174A9.953 9.953 0 0 1 8 18a9.953 9.953 0 0 1-5.385-1.572ZM16.25 5.75a.75.75 0 0 0-1.5 0v2h-2a.75.75 0 0 0 0 1.5h2v2a.75.75 0 0 0 1.5 0v-2h2a.75.75 0 0 0 0-1.5h-2v-2Z" />
          </svg>
        {/if}
        <span class="min-w-0 truncate">{following ? "Unfollow" : "Follow"} {authorHandle}</span>
      </button>
    {/if}

    {#if muteAction}
      <button
        type="button"
        role="menuitem"
        data-testid="note-actions-toggle-mute"
        onclick={handleMuteClick}
        class={MENU_ITEM}
      >
        {#if muted}
          <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4 shrink-0 text-slate-400" aria-hidden="true">
            <path d="M10 3.75a.75.75 0 0 0-1.264-.546L4.703 7H3.167a.75.75 0 0 0-.7.48A6.985 6.985 0 0 0 2 10c0 .887.165 1.737.468 2.52.111.29.39.48.7.48h1.535l4.033 3.796A.75.75 0 0 0 10 16.25V3.75ZM15.95 5.05a.75.75 0 0 0-1.06 1.061 5.5 5.5 0 0 1 0 7.778.75.75 0 0 0 1.06 1.06 7 7 0 0 0 0-9.899Z" />
            <path d="M13.829 7.172a.75.75 0 0 0-1.061 1.06 2.5 2.5 0 0 1 0 3.536.75.75 0 0 0 1.06 1.06 4 4 0 0 0 0-5.656Z" />
          </svg>
        {:else}
          <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4 shrink-0 text-slate-400" aria-hidden="true">
            <path d="M9.547 3.062A.75.75 0 0 1 10 3.75v12.5a.75.75 0 0 1-1.264.546L4.703 13H3.167a.75.75 0 0 1-.7-.48A6.985 6.985 0 0 1 2 10c0-.887.165-1.737.468-2.52a.75.75 0 0 1 .7-.48h1.535l4.033-3.796a.75.75 0 0 1 .811-.142ZM13.28 7.22a.75.75 0 1 0-1.06 1.06L13.94 10l-1.72 1.72a.75.75 0 0 0 1.06 1.06L15 11.06l1.72 1.72a.75.75 0 1 0 1.06-1.06L16.06 10l1.72-1.72a.75.75 0 0 0-1.06-1.06L15 8.94l-1.72-1.72Z" />
          </svg>
        {/if}
        <span class="min-w-0 truncate">{muted ? "Unmute" : "Mute"} {authorHandle}</span>
      </button>
    {/if}

    <div class="my-0.5 border-t border-slate-700/50" role="separator"></div>

    <button
      type="button"
      role="menuitem"
      data-testid="note-actions-copy-link"
      onclick={() => void handleCopyLink()}
      class={MENU_ITEM}
    >
      <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4 shrink-0 text-slate-400" aria-hidden="true">
        <path d="M12.232 4.232a2.5 2.5 0 0 1 3.536 3.536l-1.225 1.224a.75.75 0 0 0 1.061 1.06l1.224-1.224a4 4 0 0 0-5.656-5.656l-3 3a4 4 0 0 0 .225 5.865.75.75 0 0 0 .977-1.138 2.5 2.5 0 0 1-.142-3.667l3-3Z" />
        <path d="M11.603 7.963a.75.75 0 0 0-.977 1.138 2.5 2.5 0 0 1 .142 3.667l-3 3a2.5 2.5 0 0 1-3.536-3.536l1.225-1.224a.75.75 0 0 0-1.061-1.06l-1.224 1.224a4 4 0 1 0 5.656 5.656l3-3a4 4 0 0 0-.225-5.865Z" />
      </svg>
      <span>Copy link</span>
    </button>

    <button
      type="button"
      role="menuitem"
      data-testid="note-actions-copy-event-id"
      onclick={() => void handleCopyEventId()}
      class={MENU_ITEM}
    >
      <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4 shrink-0 text-slate-400" aria-hidden="true">
        <path d="M7 3.5A1.5 1.5 0 0 1 8.5 2h3.879a1.5 1.5 0 0 1 1.06.44l3.122 3.12A1.5 1.5 0 0 1 17 6.622V12.5a1.5 1.5 0 0 1-1.5 1.5h-1v-3.379a3 3 0 0 0-.879-2.121L10.5 5.379A3 3 0 0 0 8.379 4.5H7v-1Z" />
        <path d="M4.5 6A1.5 1.5 0 0 0 3 7.5v9A1.5 1.5 0 0 0 4.5 18h7a1.5 1.5 0 0 0 1.5-1.5v-5.879a1.5 1.5 0 0 0-.44-1.06L9.44 6.439A1.5 1.5 0 0 0 8.378 6H4.5Z" />
      </svg>
      <span>Copy Event ID</span>
    </button>

    <button
      type="button"
      role="menuitem"
      data-testid="note-actions-rebroadcast"
      disabled={rebroadcastPending}
      onclick={() => void handleRebroadcast()}
      class={MENU_ITEM}
    >
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="w-4 h-4 shrink-0 text-slate-400" aria-hidden="true">
        <path d="M5.636 14.364a6 6 0 0 1 0-8.485" />
        <path d="M14.364 5.879a6 6 0 0 1 0 8.485" />
        <path d="M7.757 12.243a3 3 0 0 1 0-4.243" />
        <path d="M12.243 8a3 3 0 0 1 0 4.243" />
        <circle cx="10" cy="10.12" r="1" fill="currentColor" stroke="none" />
      </svg>
      <span>{rebroadcastPending ? "Rebroadcasting…" : "Rebroadcast"}</span>
    </button>

    <button
      type="button"
      role="menuitem"
      data-testid="note-actions-show-raw"
      onclick={handleShowRaw}
      class={MENU_ITEM}
    >
      <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4 shrink-0 text-slate-400" aria-hidden="true">
        <path
          fill-rule="evenodd"
          d="M6.28 5.22a.75.75 0 0 1 0 1.06L2.56 10l3.72 3.72a.75.75 0 0 1-1.06 1.06L.97 10.53a.75.75 0 0 1 0-1.06l4.25-4.25a.75.75 0 0 1 1.06 0Zm7.44 0a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L17.44 10l-3.72-3.72a.75.75 0 0 1 0-1.06ZM11.377 2.011a.75.75 0 0 1 .612.867l-2.5 14.5a.75.75 0 0 1-1.478-.255l2.5-14.5a.75.75 0 0 1 .866-.612Z"
          clip-rule="evenodd"
        />
      </svg>
      <span>Show raw data</span>
    </button>

    {#if showReportItem}
      <div class="my-0.5 border-t border-slate-700/50" role="separator"></div>
      <button
        type="button"
        role="menuitem"
        data-testid="note-actions-report"
        onclick={handleReportClick}
        class="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-rose-200 hover:bg-rose-500/15 hover:text-rose-100 transition-colors cursor-pointer"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4 shrink-0 text-rose-300/80" aria-hidden="true">
          <path d="M3.5 2.75a.75.75 0 0 0-1.5 0v14.5a.75.75 0 0 0 1.5 0v-4.392l1.657-.348a6.449 6.449 0 0 1 4.271.572 7.948 7.948 0 0 0 5.965.524l2.078-.64A.75.75 0 0 0 18 12.25v-8.5a.75.75 0 0 0-.904-.734l-2.38.501a7.25 7.25 0 0 1-4.186-.363l-.502-.2a8.75 8.75 0 0 0-5.053-.439l-1.475.31V2.75Z" />
        </svg>
        <span>Report post</span>
      </button>
    {/if}
  </div>
{/if}

{#if reportAccountPubkey && activeAccount}
  <ReportPostModal
    open={true}
    {event}
    account={activeAccount}
    onMute={muteAction && !muted ? () => muteAction?.(authorPubKey, true) : null}
    onClose={() => {
      reportAccountPubkey = null;
    }}
  />
{/if}

{#if muteConfirmOpen && muteAction}
  <div
    use:portal
    data-note-no-thread-nav
    class="fixed inset-0 z-50 flex items-center justify-center p-4"
  >
    <button
      type="button"
      aria-label="Close mute confirmation"
      onclick={() => {
        muteConfirmOpen = false;
      }}
      class="absolute inset-0 bg-black/75 backdrop-blur-sm cursor-default"
    ></button>

    <div
      bind:this={muteDialogEl}
      role="alertdialog"
      tabindex={-1}
      aria-modal="true"
      aria-label={`Mute ${authorHandle}?`}
      data-testid="note-mute-confirm"
      data-note-no-thread-nav
      class="relative z-10 w-full max-w-sm rounded-3xl border glass-popover p-5 text-slate-100 outline-none"
    >
      <h2 class="break-words text-base font-bold text-white">Mute {authorHandle}?</h2>
      <p class="mt-2 text-xs leading-relaxed text-slate-300">
        Their pubkey will be added to your public Nostr mute list.
      </p>
      <div class="mt-5 flex items-center justify-end gap-2.5">
        <button
          type="button"
          onclick={() => {
            muteConfirmOpen = false;
          }}
          class="inline-flex min-h-9 items-center justify-center rounded-full glass-btn px-4 text-xs font-semibold cursor-pointer"
        >
          Cancel
        </button>
        <button
          type="button"
          data-testid="note-mute-confirm-confirm"
          onclick={() => {
            muteAction?.(authorPubKey, true);
            muteConfirmOpen = false;
          }}
          class="inline-flex min-h-9 items-center justify-center rounded-full glass-btn-primary px-4 text-xs font-semibold cursor-pointer"
        >
          Mute
        </button>
      </div>
    </div>
  </div>
{/if}

{#if rawOpen}
  <div
    use:portal
    data-note-no-thread-nav
    class="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
  >
    <button
      type="button"
      aria-label="Close raw event"
      onclick={() => {
        rawOpen = false;
      }}
      class="absolute inset-0 bg-black/75 backdrop-blur-sm cursor-default"
    ></button>

    <div
      bind:this={rawDialogEl}
      role="dialog"
      tabindex={-1}
      aria-modal="true"
      aria-label="Raw event"
      data-testid="note-raw-data-sheet"
      data-note-no-thread-nav
      class="relative z-10 w-full max-w-2xl rounded-3xl border glass-popover p-5 text-slate-100 outline-none"
    >
      <div class="flex items-center justify-between gap-3">
        <h2 class="text-base font-bold text-white">Raw event</h2>

        <div class="flex items-center gap-2">
          <button
            type="button"
            data-testid="note-raw-data-copy"
            onclick={() => void handleCopyRawJson()}
            class="inline-flex h-9 items-center justify-center gap-1.5 rounded-full glass-btn px-3.5 text-xs font-semibold cursor-pointer"
          >
            {#if rawCopied}
              <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5 text-emerald-400" aria-hidden="true">
                <path
                  fill-rule="evenodd"
                  d="M16.704 5.29a1 1 0 0 1 0 1.42l-7.5 7.5a1 1 0 0 1-1.414 0l-3.5-3.5a1 1 0 1 1 1.414-1.42L8.5 12.086l6.79-6.796a1 1 0 0 1 1.414 0Z"
                  clip-rule="evenodd"
                />
              </svg>
              <span>Copied</span>
            {:else}
              <svg viewBox="0 0 20 20" fill="currentColor" class="w-3.5 h-3.5 text-slate-400" aria-hidden="true">
                <path d="M7 3.5A1.5 1.5 0 0 1 8.5 2h3.879a1.5 1.5 0 0 1 1.06.44l3.122 3.12A1.5 1.5 0 0 1 17 6.622V12.5a1.5 1.5 0 0 1-1.5 1.5h-1v-3.379a3 3 0 0 0-.879-2.121L10.5 5.379A3 3 0 0 0 8.379 4.5H7v-1Z" />
                <path d="M4.5 6A1.5 1.5 0 0 0 3 7.5v9A1.5 1.5 0 0 0 4.5 18h7a1.5 1.5 0 0 0 1.5-1.5v-5.879a1.5 1.5 0 0 0-.44-1.06L9.44 6.439A1.5 1.5 0 0 0 8.378 6H4.5Z" />
              </svg>
              <span>Copy JSON</span>
            {/if}
          </button>

          <button
            type="button"
            aria-label="Close raw event"
            onclick={() => {
              rawOpen = false;
            }}
            class="inline-flex h-9 w-9 items-center justify-center rounded-full glass-btn cursor-pointer"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
              <path
                d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z"
              />
            </svg>
          </button>
        </div>
      </div>

      <div class="mt-4 overflow-hidden rounded-2xl border border-slate-800/80 bg-slate-950/75">
        <pre
          class="max-h-[70dvh] overflow-auto whitespace-pre-wrap break-all px-4 py-3.5 font-mono text-[11.5px] leading-5 text-slate-200 select-text"
        >{rawJson}</pre>
      </div>
    </div>
  </div>
{/if}
