<script lang="ts" module>
  export type SignInModalMode = "sign-in" | "create-profile" | "account";
</script>

<script lang="ts">
  import SharedSignInModal, {
    type SignInModalQuickAccount,
  } from "@iris/svelte-ui/SignInModal.svelte";
  import {
    sanitizeAuthErrorMessage,
    type ImmediateKeyKind,
  } from "@iris/svelte-ui/authInput";
  import { copyToClipboard } from "@iris/svelte-ui/clipboard";
  import {
    accountMethodLabel,
    authStore,
    canWriteAccount,
    parseAccountInput,
    type GraphAccount,
  } from "../utils/auth";
  import {
    getSharedLoginBackupUrl,
    getSharedLoginOrigin,
    isSharedLoginEnabled,
  } from "../utils/sharedLogin";
  import { portal } from "../utils/infiniteScroll";
  import { publishSignedEvent } from "../utils/liveNostr";
  import { authState } from "../utils/stores";
  import { graphClient } from "../worker/graphClient";
  import Avatar from "./Avatar.svelte";
  import UserName from "./UserName.svelte";

  const PRIMARY_BTN =
    "inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-full bg-gradient-to-t from-violet-700 to-violet-500 px-5 text-sm font-semibold text-white shadow-lg shadow-violet-950/50 transition hover:brightness-110 disabled:opacity-55 cursor-pointer";
  const NEUTRAL_BTN =
    "inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-full glass-btn px-5 text-sm font-semibold disabled:opacity-55 cursor-pointer";
  const SMALL_NEUTRAL_BTN =
    "inline-flex min-h-9 items-center justify-center rounded-full glass-btn px-4 text-xs font-semibold cursor-pointer";
  const FIELD_CLASS =
    "w-full rounded-full glass-input px-4 py-2.5 text-center text-sm placeholder:text-slate-400";

  interface Props {
    open: boolean;
    initialMode?: SignInModalMode;
    onClose: () => void;
    onSignedIn?: (account: GraphAccount) => void;
    onSignedOut?: (pubkey: string) => void;
    onViewAs?: (pubkey: string) => void;
  }

  let {
    open,
    initialMode = undefined,
    onClose,
    onSignedIn = undefined,
    onSignedOut = undefined,
    onViewAs = undefined,
  }: Props = $props();

  let mode = $state<SignInModalMode>("create-profile");
  let bunkerOpen = $state(false);
  let bunkerInput = $state("");
  let profileName = $state("");
  let busy = $state<
    null | "extension" | "bunker-form" | "key" | "create" | "shared" | "create-shared"
  >(null);
  let error = $state<string | null>(null);
  let secretCopied = $state(false);
  let sharedLoginEnabled = $state(isSharedLoginEnabled());
  let hadActiveOnOpen = false;

  let abortCtrl: AbortController | null = null;
  let bunkerInputEl = $state<HTMLInputElement | null>(null);

  const activeAccount = $derived($authState.activeAccount);
  const availableSharedAccounts = $derived(
    $authState.accounts.filter(
      (account) => account.method === "shared" && account.pubkey !== activeAccount?.pubkey
    )
  );
  const sharedQuickAccounts = $derived<SignInModalQuickAccount[]>(
    sharedLoginEnabled
      ? availableSharedAccounts.map((account) => ({
          id: account.pubkey,
          name: account.name ?? "",
          subtitle: busy === "shared" ? "Connecting…" : "Iris Login",
          avatarKey: account.pubkey,
          actionLabel: "Continue",
        }))
      : []
  );
  const showSharedLoginLink = $derived(
    Boolean(mode === "sign-in" && sharedLoginEnabled && error && /login\.iris\.to|Iris Login/i.test(error))
  );
  const hasLocalSecret = $derived(
    Boolean(
      activeAccount?.nsec && (activeAccount.method === "generated" || activeAccount.method === "nsec")
    )
  );
  const iconSrc = `${import.meta.env.BASE_URL}icon-192.png`;

  $effect(() => {
    const isOpen = open;
    const initMode = initialMode;
    if (!isOpen) {
      abortCtrl?.abort();
      abortCtrl = null;
      busy = null;
      error = null;
      bunkerInput = "";
      bunkerOpen = false;
      profileName = "";
      secretCopied = false;
      return;
    }
    authStore.syncExtensionAvailability();
    sharedLoginEnabled = isSharedLoginEnabled();
    const initialActive = authStore.getSnapshot().activeAccount;
    hadActiveOnOpen = Boolean(initialActive);
    if (sharedLoginEnabled) {
      void authStore.hydrateSharedAccounts();
    }
    mode = initMode ?? (initialActive ? "account" : "create-profile");
    error = null;
  });

  $effect(() => {
    if (!open || hadActiveOnOpen || busy !== null) return;
    if (activeAccount && activeAccount.method === "shared") {
      onSignedIn?.(activeAccount);
      onClose();
    }
  });

  $effect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        secretCopied = false;
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  });

  $effect(() => {
    if (!open) return;
    if (mode === "sign-in" && bunkerOpen) {
      bunkerInputEl?.focus();
    }
  });

  function switchMode(next: SignInModalMode) {
    abortCtrl?.abort();
    abortCtrl = null;
    busy = null;
    error = null;
    bunkerOpen = false;
    mode = next;
  }

  async function handleSharedLogin(
    pubkey?: string,
    options?: { syncGlobal?: boolean },
    signal?: AbortSignal,
    busyKind: "shared" | "create-shared" = "shared"
  ): Promise<boolean> {
    if (busy) return false;
    const ctrl = signal ? null : new AbortController();
    if (ctrl) abortCtrl = ctrl;
    const effectiveSignal = signal ?? ctrl!.signal;
    busy = busyKind;
    error = null;
    try {
      const account = await authStore.signInWithSharedLogin(pubkey, effectiveSignal, options);
      if (effectiveSignal.aborted) return false;
      onSignedIn?.(account);
      onClose();
      return true;
    } catch (err) {
      if (!effectiveSignal.aborted) {
        error = sanitizeAuthErrorMessage(err, "Could not sign in with Iris Login.");
      }
      return false;
    } finally {
      if (ctrl && abortCtrl === ctrl) abortCtrl = null;
      if (busy === busyKind) busy = null;
    }
  }

  async function handleExtensionLogin(): Promise<boolean> {
    if (busy) return false;
    busy = "extension";
    error = null;
    try {
      const account = await authStore.signInWithExtension();
      onSignedIn?.(account);
      onClose();
      return true;
    } catch (err) {
      error = sanitizeAuthErrorMessage(err, "Could not connect to your Nostr extension.");
      return false;
    } finally {
      if (busy === "extension") busy = null;
    }
  }

  async function handleBunkerConnect(e?: SubmitEvent) {
    e?.preventDefault();
    if (busy) return;
    const trimmed = bunkerInput.trim();
    if (!trimmed) {
      error = "Paste a bunker:// link or NIP-05 remote signer address.";
      return;
    }
    const ctrl = new AbortController();
    abortCtrl = ctrl;
    busy = "bunker-form";
    error = null;
    try {
      const account = await authStore.signInWithBunker(trimmed, ctrl.signal);
      if (ctrl.signal.aborted) return;
      onSignedIn?.(account);
      onClose();
    } catch (err) {
      if (!ctrl.signal.aborted) {
        error = sanitizeAuthErrorMessage(err, "Could not connect to remote signer.");
      }
    } finally {
      if (abortCtrl === ctrl) abortCtrl = null;
      if (busy === "bunker-form") busy = null;
    }
  }

  async function handleKeyLogin(
    raw: string,
    _kind: ImmediateKeyKind | null,
    signal: AbortSignal
  ): Promise<boolean> {
    const trimmed = raw.trim();
    if (!trimmed || busy) return false;
    const parsed = parseAccountInput(trimmed);
    if (parsed.kind === "invalid") {
      error = "Enter a valid nsec, npub, hex key, or bunker:// URI.";
      return false;
    }
    if (parsed.kind === "account" && parsed.account.method === "npub" && onViewAs) {
      error = null;
      onViewAs(parsed.account.pubkey);
      onClose();
      return true;
    }
    busy = "key";
    error = null;
    try {
      const account = await authStore.signInWithKeyInput(trimmed, signal);
      if (signal.aborted) return false;
      onSignedIn?.(account);
      onClose();
      return true;
    } catch (err) {
      if (!signal.aborted) {
        error = sanitizeAuthErrorMessage(err, "Could not sign in with that key.");
      }
      return false;
    } finally {
      if (busy === "key") busy = null;
    }
  }

  async function handleCreateProfile(name: string): Promise<boolean> {
    if (busy) return false;
    busy = "create";
    error = null;
    try {
      const { account, profileEvent } = await authStore.createAccount(name.slice(0, 80));
      if (account.name) {
        void graphClient.upsertProfile({ pubKey: account.pubkey, name: account.name });
      }
      if (profileEvent) {
        void publishSignedEvent(profileEvent).catch(() => {});
      }
      onSignedIn?.(account);
      onClose();
      return true;
    } catch (err) {
      error = sanitizeAuthErrorMessage(err, "Could not create profile.");
      return false;
    } finally {
      if (busy === "create") busy = null;
    }
  }

  async function handleSignOutAccount(account: GraphAccount) {
    const isActive = account.pubkey === activeAccount?.pubkey;
    const isShared = account.method === "shared";
    const basePrompt = isActive
      ? "Sign out of this profile on this device?"
      : isShared
        ? "Remove this profile from Iris Login in this browser?"
        : "Remove this profile from this device?";
    const msg = account.nsec
      ? `${basePrompt} Make sure you have backed up your secret key (nsec) first.`
      : isShared && !isActive
        ? `${basePrompt} Make sure you have backed up your secret key first.`
        : basePrompt;
    if (!window.confirm(msg)) return;
    if (isShared && !isActive) {
      error = null;
      const removed = await authStore.removeSharedAccount(account.pubkey);
      if (!removed) {
        error = "Could not remove this profile from Iris Login.";
      }
      return;
    }
    authStore.signOut(account.pubkey);
    if (isActive) {
      onSignedOut?.(account.pubkey);
      const snap = authStore.getSnapshot();
      if (snap.accounts.length === 0 || !snap.activeAccount) {
        onClose();
      }
    }
  }

  async function handleCopySecret() {
    if (!activeAccount?.nsec) return;
    const res = await copyToClipboard(activeAccount.nsec);
    if (res === "copied") {
      secretCopied = true;
      setTimeout(() => {
        secretCopied = false;
      }, 1800);
    } else {
      error = "Copy failed. Try downloading the key file instead.";
    }
  }

  function handleDownloadSecret() {
    if (!activeAccount?.nsec) return;
    const blob = new Blob([`${activeAccount.nsec}\n`], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `nostr-key-${activeAccount.npub.slice(0, 16)}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
</script>

{#if open}
  <div
    use:portal
    class="fixed inset-0 z-50 flex items-center justify-center p-4 select-none"
    role="dialog"
    aria-modal="true"
    aria-label={mode === "create-profile"
      ? "Join the party"
      : mode === "account"
        ? "Account"
        : "Sign in"}
  >
    <button
      type="button"
      aria-label="Close sign-in dialog"
      onclick={onClose}
      class="absolute inset-0 bg-black/75 backdrop-blur-sm cursor-default"
    ></button>

    <div
      class="relative z-10 w-full max-w-[24rem] max-h-[90dvh] overflow-y-auto rounded-3xl border glass-popover p-6 text-slate-100"
    >
      <button
        type="button"
        onclick={onClose}
        aria-label="Close"
        class="absolute top-4 right-4 inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
          <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
        </svg>
      </button>

      {#if mode !== "account"}
        <div
          class="pt-1 graph-sign-in-panel"
          oninput={() => {
            error = null;
          }}
          onpaste={() => {
            error = null;
          }}
        >
          <SharedSignInModal
            open={true}
            modal={false}
            mode={mode}
            onModeChange={(next) => switchMode(next)}
            {iconSrc}
            createTitle="Join the party"
            signInTitle="Sign in"
            nameLabel="What's your name?"
            nameOptionalLabel=""
            namePlaceholder="What's your name?"
            bind:nameValue={profileName}
            createSubmitLabel="Go"
            createBusyLabel="Starting…"
            alreadyHaveAccountLabel="Already have a profile?"
            signInSwitchLabel="Sign in"
            dontHaveAccountLabel="Don't have a profile?"
            createSwitchLabel="Create a profile"
            disabled={busy === "bunker-form" || busy === "create-shared"}
            error={error ?? ""}
            quickAccounts={sharedQuickAccounts}
            onSelectQuickAccount={(account, signal) =>
              handleSharedLogin(account.id, { syncGlobal: !activeAccount }, signal)}
            extensionAvailable={$authState.extensionAvailable}
            onExtensionLogin={() => handleExtensionLogin()}
            onSharedLogin={sharedLoginEnabled
              ? (signal) => handleSharedLogin(undefined, undefined, signal)
              : undefined}
            onKeyLogin={handleKeyLogin}
            allowPublicKey={true}
            allowHexKey={true}
            hexMode="public"
            keyLabel="Secret or public key"
            keyPlaceholder="Paste secret or public key"
            showKeySubmitButton={true}
            keySubmitLabel="Continue"
            keyBusyLabel="Signing in…"
            onCreateProfile={(name) => handleCreateProfile(name)}
          >
            {#snippet quickAccountAvatar(account)}
              <Avatar
                width={28}
                pubKey={account.id}
                name={account.name || undefined}
                showBadge={false}
                showTooltip={false}
              />
            {/snippet}

            {#snippet quickAccountName(account)}
              <UserName
                pubKey={account.id}
                name={account.name || undefined}
                realClassName="text-white"
                placeholderClassName="italic text-violet-100/90"
              />
            {/snippet}

            {#snippet createAfterForm()}
              {#if !activeAccount && sharedLoginEnabled && availableSharedAccounts.length > 0}
                {@const primaryShared = availableSharedAccounts[0]}
                <button
                  type="button"
                  data-testid="create-mode-shared-login"
                  disabled={busy !== null}
                  onclick={() =>
                    void handleSharedLogin(primaryShared.pubkey, undefined, undefined, "create-shared")}
                  class={`${NEUTRAL_BTN} justify-between px-3.5 py-2 min-h-11 text-left`}
                >
                  <span class="flex items-center gap-2.5 min-w-0">
                    <Avatar
                      width={26}
                      pubKey={primaryShared.pubkey}
                      name={primaryShared.name}
                      showBadge={false}
                      showTooltip={false}
                    />
                    <span class="min-w-0 flex flex-col leading-tight">
                      <span class="text-xs font-semibold text-slate-100 truncate">
                        <UserName
                          pubKey={primaryShared.pubkey}
                          name={primaryShared.name}
                          realClassName="text-slate-100"
                          placeholderClassName="italic text-slate-300"
                        />
                      </span>
                      <span class="text-[11px] font-normal text-slate-400">
                        {busy === "create-shared" ? "Connecting…" : "Continue with Iris Login"}
                      </span>
                    </span>
                  </span>
                  <span class="text-xs font-semibold text-violet-300 shrink-0">Use</span>
                </button>
              {/if}
            {/snippet}

            {#snippet signInMethods()}
              {#if !bunkerOpen}
                <button
                  type="button"
                  data-testid="remote-signer-toggle"
                  disabled={busy !== null}
                  onclick={() => {
                    error = null;
                    bunkerOpen = true;
                  }}
                  class={$authState.extensionAvailable || sharedLoginEnabled
                    ? NEUTRAL_BTN
                    : PRIMARY_BTN}
                >
                  Sign in with remote signer
                </button>
              {:else}
                <form
                  onsubmit={(e) => void handleBunkerConnect(e)}
                  class="w-full flex flex-col gap-2 rounded-2xl bg-slate-900/70 border border-slate-700/70 p-3"
                >
                  <div class="text-xs font-medium text-slate-300 text-center">
                    Remote signer (NIP-46 bunker)
                  </div>
                  <input
                    bind:this={bunkerInputEl}
                    type="text"
                    value={bunkerInput}
                    oninput={(e) => {
                      bunkerInput = (e.currentTarget as HTMLInputElement).value;
                      error = null;
                    }}
                    placeholder="bunker://… or name@domain"
                    autocomplete="off"
                    autocapitalize="none"
                    spellcheck={false}
                    class={FIELD_CLASS}
                  />
                  <div class="flex gap-2">
                    <button
                      type="submit"
                      disabled={busy !== null || !bunkerInput.trim()}
                      class={`${PRIMARY_BTN} min-h-9 text-xs`}
                    >
                      {busy === "bunker-form" ? "Connecting…" : "Connect"}
                    </button>
                    <button
                      type="button"
                      onclick={() => {
                        abortCtrl?.abort();
                        busy = null;
                        bunkerOpen = false;
                      }}
                      class={`${SMALL_NEUTRAL_BTN} shrink-0`}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              {/if}
            {/snippet}

            {#snippet errorExtra()}
              {#if showSharedLoginLink}
                <a
                  href={getSharedLoginOrigin()}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="font-semibold text-white underline hover:text-violet-200"
                >
                  Open login.iris.to
                </a>
              {/if}
            {/snippet}

            {#snippet footerExtra()}
              {#if activeAccount}
                <button
                  type="button"
                  onclick={() => switchMode("account")}
                  class="text-xs text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
                >
                  Back to profiles
                </button>
              {/if}
            {/snippet}
          </SharedSignInModal>
        </div>
      {:else}
        <div class="flex flex-col gap-4 pt-1">
          <h2 class="text-lg font-bold tracking-tight">Profiles on this device</h2>

          {#if $authState.accounts.length > 0}
            <div class="flex flex-col gap-1.5">
              {#each $authState.accounts as account (account.pubkey)}
                {@const isActive = account.pubkey === activeAccount?.pubkey}
                {@const writable = canWriteAccount(account, $authState.extensionPending)}
                <div
                  class={`flex items-center gap-2.5 rounded-2xl border px-3 py-2.5 transition-colors ${
                    isActive
                      ? "bg-violet-500/20 border-violet-400/50"
                      : "bg-slate-900/65 border-slate-700/60 hover:border-slate-600"
                  }`}
                >
                  <button
                    type="button"
                    disabled={busy !== null}
                    onclick={() => {
                      if (!isActive) {
                        if (account.method === "shared") {
                          void handleSharedLogin(account.pubkey, { syncGlobal: false });
                        } else {
                          authStore.switchAccount(account.pubkey);
                          onSignedIn?.(account);
                        }
                      }
                    }}
                    class="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                  >
                    <Avatar
                      width={36}
                      pubKey={account.pubkey}
                      name={account.name}
                      showBadge={false}
                      showTooltip={false}
                    />
                    <div class="min-w-0 flex-1">
                      <div class="text-sm truncate">
                        <UserName
                          pubKey={account.pubkey}
                          name={account.name}
                          realClassName="font-semibold text-slate-100"
                          placeholderClassName="italic text-slate-300"
                        />
                      </div>
                      <div class="flex items-center gap-1.5 text-[11px] text-slate-400">
                        <span>{accountMethodLabel(account.method)}</span>
                        {#if !writable}
                          <span>·</span>
                          <span class="text-slate-400">Read-only</span>
                        {/if}
                      </div>
                    </div>
                  </button>
                  {#if account.method !== "shared" || isActive || sharedLoginEnabled}
                    <button
                      type="button"
                      onclick={() => void handleSignOutAccount(account)}
                      title={isActive ? "Sign out" : "Remove profile"}
                      aria-label={isActive ? "Sign out" : "Remove profile"}
                      class="inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-400 hover:text-rose-300 hover:bg-rose-500/15 transition-colors cursor-pointer shrink-0"
                    >
                      <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
                        <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
                      </svg>
                    </button>
                  {/if}
                </div>
              {/each}
            </div>
          {:else}
            <p class="text-xs text-slate-400">No profiles signed in yet.</p>
          {/if}

          {#if hasLocalSecret && activeAccount?.nsec}
            <div
              class="rounded-2xl bg-slate-900/75 border border-slate-700/70 p-3 flex items-center justify-between gap-2"
            >
              <span class="text-xs font-semibold text-slate-200">Secret key</span>
              <div class="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onclick={() => void handleCopySecret()}
                  class={SMALL_NEUTRAL_BTN}
                >
                  {secretCopied ? "Copied" : "Copy"}
                </button>
                <button type="button" onclick={handleDownloadSecret} class={SMALL_NEUTRAL_BTN}>
                  Download
                </button>
              </div>
            </div>
          {:else if activeAccount?.method === "shared" && isSharedLoginEnabled()}
            <div
              class="rounded-2xl bg-slate-900/75 border border-slate-700/70 p-3 flex items-center justify-between gap-2"
            >
              <span class="text-xs font-semibold text-slate-200">Iris Login key</span>
              <a
                href={getSharedLoginBackupUrl(activeAccount.npub, getSharedLoginOrigin())}
                target="_blank"
                rel="noopener noreferrer"
                class={SMALL_NEUTRAL_BTN}
              >
                Backup
              </a>
            </div>
          {/if}

          {#if error}
            <div
              role="alert"
              class="w-full rounded-xl bg-rose-500/15 border border-rose-400/40 px-3 py-2 text-center text-xs text-rose-200"
            >
              {error}
            </div>
          {/if}

          <div class="flex flex-col gap-2 pt-1 border-t border-slate-800/90">
            <div class="flex gap-2">
              <button
                type="button"
                onclick={() => switchMode("sign-in")}
                class={`${NEUTRAL_BTN} min-h-10 text-xs`}
              >
                Add account
              </button>
              <button
                type="button"
                onclick={() => switchMode("create-profile")}
                class={`${NEUTRAL_BTN} min-h-10 text-xs`}
              >
                Create profile
              </button>
            </div>
            {#if activeAccount}
              <button
                type="button"
                data-testid="modal-sign-out"
                onclick={() => void handleSignOutAccount(activeAccount)}
                class="inline-flex min-h-10 w-full items-center justify-center rounded-full bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/40 px-4 text-xs font-semibold text-rose-200 transition-colors cursor-pointer"
              >
                Sign out
              </button>
            {/if}
          </div>
        </div>
      {/if}
    </div>
  </div>
{/if}

<style>
  .graph-sign-in-panel {
    --surface: rgba(12, 17, 32, 0.78);
    --surface-raised: var(--glass-bg-input, rgba(9, 13, 24, 0.52));
    --text: #f1f5f9;
    --text-muted: #94a3b8;
    --accent: #7c3aed;
    --accent-contrast: #ffffff;
    --control-bg: rgba(30, 41, 59, 0.72);
    --control-hover: rgba(51, 65, 85, 0.85);
    --control-border: var(--glass-border, rgba(100, 116, 139, 0.48));
    --line: rgba(30, 41, 59, 0.9);
    --danger-text: #fecdd3;
  }

  .graph-sign-in-panel :global(.iris-auth-icon) {
    border-radius: 1rem;
    box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.35);
  }

  .graph-sign-in-panel :global(.iris-auth-title) {
    font-size: 1.25rem;
    letter-spacing: -0.025em;
  }

  .graph-sign-in-panel :global(.iris-auth-input) {
    min-height: 2.65rem;
    padding: 0.625rem 1rem;
    font-size: 0.875rem;
  }

  .graph-sign-in-panel :global(.iris-auth-primary-btn),
  .graph-sign-in-panel :global(.iris-auth-quick-btn.primary) {
    min-height: 2.75rem;
    background: linear-gradient(to top, #6d28d9, #8b5cf6);
    box-shadow: 0 10px 15px -3px rgba(46, 16, 101, 0.5);
    font-size: 0.875rem;
    font-weight: 600;
  }

  .graph-sign-in-panel :global(.iris-auth-neutral-btn) {
    min-height: 2.75rem;
    font-size: 0.875rem;
    font-weight: 600;
  }

  .graph-sign-in-panel :global(.iris-auth-secondary-btn) {
    min-height: 2.25rem;
    padding: 0.4rem 1rem;
    font-size: 0.75rem;
    font-weight: 600;
  }

  .graph-sign-in-panel :global(.iris-auth-footer-link) {
    font-size: 0.75rem;
    font-weight: 400;
  }

  .graph-sign-in-panel :global(.iris-auth-divider) {
    font-size: 0.6875rem;
  }

  .graph-sign-in-panel :global(.iris-auth-error) {
    padding: 0.5rem 0.75rem;
    border-radius: 0.75rem;
    border: 1px solid rgba(251, 113, 133, 0.4);
    background: rgba(244, 63, 94, 0.15);
    font-size: 0.75rem;
    font-weight: 400;
  }

  .graph-sign-in-panel :global(.iris-auth-footer) {
    border-top-color: rgba(30, 41, 59, 0.9);
  }
</style>
