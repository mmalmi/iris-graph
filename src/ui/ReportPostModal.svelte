<script lang="ts">
  import type { NostrEvent } from "nostr-pubsub";
  import { untrack } from "svelte";
  import { authStore, signAccountEvent, type GraphAccount } from "../utils/auth";
  import { portal } from "../utils/infiniteScroll";
  import { publishSignedEvent } from "../utils/liveNostr";
  import {
    createReportDraft,
    MAX_REPORT_DETAILS_LENGTH,
    REPORT_REASONS,
    type ReportReason,
  } from "../utils/reporting";

  interface Props {
    open: boolean;
    event: NostrEvent;
    account: GraphAccount;
    /** Mutes the post's author; offered as a checkbox when present. */
    onMute?: (() => void) | null;
    onClose: () => void;
  }

  let { open, event, account, onMute = null, onClose }: Props = $props();

  const titleId = `report-post-title-${Math.random().toString(36).slice(2, 8)}`;

  let reason = $state<ReportReason>("spam");
  let alsoMute = $state(false);
  let details = $state("");
  let pending = $state<"signing" | "publishing" | null>(null);
  let published = $state(false);
  let acceptedRelayCount = $state(0);
  let error = $state("");
  let dialogEl = $state<HTMLDivElement | null>(null);

  // Reset form when opening or targeting a different post/account.
  $effect(() => {
    const isOpen = open;
    const _eventId = event.id;
    const _accountPk = account.pubkey;
    void _eventId;
    void _accountPk;
    if (!isOpen) return;
    reason = "spam";
    alsoMute = false;
    details = "";
    pending = null;
    published = false;
    acceptedRelayCount = 0;
    error = "";
  });

  // Focus management and capture-phase Escape handling so Escape closes only this modal.
  $effect(() => {
    if (!open) return;
    const prevFocused =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const raf = requestAnimationFrame(() => {
      dialogEl?.focus({ preventScroll: true });
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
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

  async function handleSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (pending || published) return;
    const author = untrack(() => account);
    const targetEvent = untrack(() => event);
    const selectedReason = reason;
    const noteDetails = details;
    const shouldMute = alsoMute;

    pending = "signing";
    error = "";
    try {
      const draft = createReportDraft(targetEvent, selectedReason, noteDetails);
      const signed = await signAccountEvent(author, draft);
      if (!open || authStore.getSnapshot().activeAccount?.pubkey !== author.pubkey) return;
      pending = "publishing";
      const result = await publishSignedEvent(signed);
      if (!open || authStore.getSnapshot().activeAccount?.pubkey !== author.pubkey) return;
      if (!result.accepted) {
        throw new Error("Could not send the report to any connected relay. Try again.");
      }
      acceptedRelayCount = result.acceptedRelays.length;
      published = true;
      if (shouldMute) {
        onMute?.();
      }
    } catch (cause) {
      if (open) {
        error = cause instanceof Error ? cause.message : "Could not publish the report. Try again.";
      }
    } finally {
      if (open) {
        pending = null;
      }
    }
  }
</script>

{#if open}
  <div
    use:portal
    data-note-no-thread-nav
    class="fixed inset-0 z-50 flex items-center justify-center p-4"
  >
    <button
      type="button"
      aria-label="Close report dialog"
      onclick={onClose}
      class="absolute inset-0 bg-black/75 backdrop-blur-sm cursor-default"
    ></button>

    <div
      bind:this={dialogEl}
      role="dialog"
      tabindex={-1}
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid="report-post-dialog"
      data-note-no-thread-nav
      class="relative z-10 w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-3xl border glass-popover p-5 text-slate-100 outline-none"
    >
      <div class="flex items-center justify-between gap-3 mb-4">
        <h2 id={titleId} class="text-base font-bold tracking-tight text-white">Report post</h2>
        <button
          type="button"
          onclick={onClose}
          aria-label="Close"
          class="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer shrink-0"
        >
          <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
            <path
              d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z"
            />
          </svg>
        </button>
      </div>

      {#if published}
        <p role="status" class="text-sm text-slate-200">
          {acceptedRelayCount > 0
            ? `Report published to ${acceptedRelayCount} ${acceptedRelayCount === 1 ? "relay" : "relays"}.`
            : "Report published."}
        </p>
        <button
          type="button"
          onclick={onClose}
          class="mt-5 inline-flex min-h-10 w-full items-center justify-center rounded-full glass-btn-primary px-4 py-2 text-sm font-semibold cursor-pointer"
        >
          Done
        </button>
      {:else}
        <form onsubmit={(e) => void handleSubmit(e)} class="flex flex-col gap-3.5">
          <label class="flex flex-col gap-1.5 text-xs font-medium text-slate-300">
            <span>Reason</span>
            <select
              data-testid="report-reason-select"
              bind:value={reason}
              disabled={pending !== null}
              class="w-full rounded-xl glass-input px-3 py-2.5 text-sm text-slate-100 cursor-pointer disabled:opacity-55"
            >
              {#each REPORT_REASONS as item (item.value)}
                <option value={item.value} class="bg-[#0c1120] text-slate-100">
                  {item.label}
                </option>
              {/each}
            </select>
          </label>

          <label class="flex flex-col gap-1.5 text-xs font-medium text-slate-300">
            <span>Details (optional)</span>
            <textarea
              data-testid="report-details-input"
              bind:value={details}
              disabled={pending !== null}
              maxlength={MAX_REPORT_DETAILS_LENGTH}
              rows={3}
              placeholder="Add context (optional)"
              class="w-full resize-y rounded-xl glass-input px-3 py-2.5 text-sm text-slate-100 placeholder:text-slate-400 disabled:opacity-55"
            ></textarea>
          </label>

          {#if onMute}
            <label class="flex items-center gap-2 text-xs text-slate-200 cursor-pointer select-none">
              <input
                data-testid="report-also-mute"
                type="checkbox"
                bind:checked={alsoMute}
                disabled={pending !== null}
                class="h-4 w-4 rounded accent-violet-500 cursor-pointer"
              />
              <span>Also mute this user</span>
            </label>
          {/if}

          <p class="text-xs text-slate-400">
            Reports are public and signed with your profile’s key.
          </p>

          {#if error}
            <p
              role="alert"
              class="rounded-xl bg-rose-500/15 border border-rose-400/40 px-3 py-2 text-xs text-rose-200"
            >
              {error}
            </p>
          {/if}

          <div class="flex items-center justify-end gap-2.5 pt-1">
            <button
              type="button"
              onclick={onClose}
              class="inline-flex min-h-9 items-center justify-center rounded-full glass-btn px-4 text-xs font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              data-testid="report-submit-btn"
              disabled={pending !== null}
              class="inline-flex min-h-9 items-center justify-center rounded-full glass-btn-primary px-4 text-xs font-semibold cursor-pointer disabled:opacity-55 disabled:cursor-default"
            >
              {pending === "signing"
                ? "Signing…"
                : pending === "publishing"
                  ? "Publishing…"
                  : "Publish report"}
            </button>
          </div>
        </form>
      {/if}
    </div>
  </div>
{/if}
