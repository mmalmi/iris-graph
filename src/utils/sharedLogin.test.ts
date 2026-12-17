import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import * as nip19 from "nostr-tools/nip19";
import {
  applySharedLoginFlag,
  createSharedLoginAppHelper,
  isSharedLoginEnabled as isSharedLoginEnabledCore,
  SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS,
  SharedLoginUnavailableError,
  type SharedLoginAccount,
  type SharedLoginClient,
  type SharedLoginSession,
  type SharedLoginStorage,
} from "@iris/identity/sharedLogin";
import {
  ACCOUNTS_STORAGE_KEY,
  accountMethodLabel,
  authStore,
  canWriteAccount,
  partitionStoredAccountsForMigration,
} from "./auth";
import {
  getSharedLoginBackupUrl,
  getSharedLoginOrigin,
  setSharedLoginForTests,
} from "./sharedLogin";

const sendRequestMock = vi.fn();
const getPublicKeyMock = vi.fn();
const closeMock = vi.fn().mockResolvedValue(undefined);
vi.mock("nostr-tools/nip46", () => ({
  parseBunkerInput: vi.fn(async (input: string) => {
    const url = new URL(input);
    return {
      pubkey: url.hostname,
      relays: url.searchParams.getAll("relay"),
      secret: url.searchParams.get("secret"),
    };
  }),
  BunkerSigner: {
    fromBunker: vi.fn((_secret: Uint8Array, bp: { pubkey: string; relays: string[]; secret: string | null }) => ({
      bp,
      sendRequest: sendRequestMock,
      getPublicKey: getPublicKeyMock,
      close: closeMock,
    })),
  },
}));

function makeStorage(): SharedLoginStorage & { map: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    map: data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function makeFakeClient() {
  const accounts: SharedLoginAccount[] = [];
  const secrets = new Map<string, Uint8Array>();
  let status: "active" | "signed_out" = "signed_out";
  let activePubkey: string | null = null;
  let updatedAt = 1000;
  let unavailable = false;
  const calls: string[] = [];

  const failIfUnavailable = () => {
    if (unavailable) throw new SharedLoginUnavailableError("Bridge unavailable");
  };

  const buildSession = (): SharedLoginSession => ({
    status,
    activeAccount:
      status === "active"
        ? accounts.find((a) => a.pubkey === activePubkey) ?? accounts.at(-1) ?? null
        : null,
    accounts: [...accounts],
    updatedAt,
  });

  const client = {
    async getSession() {
      calls.push("getSession");
      failIfUnavailable();
      return buildSession();
    },
    async listAccounts() {
      calls.push("listAccounts");
      failIfUnavailable();
      return [...accounts];
    },
    async getPublicKey(pubkey?: string) {
      calls.push(`getPublicKey:${pubkey ?? ""}`);
      failIfUnavailable();
      return pubkey ?? activePubkey ?? accounts.at(-1)!.pubkey;
    },
    async createAccount(opts?: { name?: string }) {
      calls.push("createAccount");
      failIfUnavailable();
      const sk = generateSecretKey();
      const pubkey = getPublicKey(sk);
      secrets.set(pubkey, sk);
      const entry: SharedLoginAccount = {
        pubkey,
        npub: nip19.npubEncode(pubkey),
        method: "nsec",
        name: opts?.name,
        createdAt: Date.now(),
      };
      accounts.push(entry);
      status = "active";
      activePubkey = pubkey;
      updatedAt += 100;
      return entry;
    },
    async importNsec(secret: string, opts?: { name?: string }) {
      calls.push("importNsec");
      failIfUnavailable();
      const sk = nip19.decode(secret).data as Uint8Array;
      const pubkey = getPublicKey(sk);
      secrets.set(pubkey, sk);
      const entry: SharedLoginAccount = {
        pubkey,
        npub: nip19.npubEncode(pubkey),
        method: "nsec",
        name: opts?.name,
        createdAt: Date.now(),
      };
      accounts.push(entry);
      status = "active";
      activePubkey = pubkey;
      updatedAt += 100;
      return entry;
    },
    async importRemoteSignerSession(
      session: { pubkey: string; connection: string; clientKey: string },
      opts?: { name?: string }
    ) {
      calls.push(`importRemoteSignerSession:${session.pubkey}`);
      failIfUnavailable();
      const entry: SharedLoginAccount = {
        pubkey: session.pubkey,
        npub: nip19.npubEncode(session.pubkey),
        method: "nip46",
        name: opts?.name,
        createdAt: Date.now(),
      };
      accounts.push(entry);
      status = "active";
      activePubkey = session.pubkey;
      updatedAt += 100;
      return entry;
    },
    async registerExtensionAccount(input: { pubkey: string; name?: string }) {
      calls.push(`registerExtensionAccount:${input.pubkey}`);
      failIfUnavailable();
      const entry: SharedLoginAccount = {
        pubkey: input.pubkey,
        npub: nip19.npubEncode(input.pubkey),
        method: "extension",
        name: input.name,
        createdAt: Date.now(),
      };
      accounts.push(entry);
      status = "active";
      activePubkey = input.pubkey;
      updatedAt += 100;
      return entry;
    },
    async setActiveAccount(pubkey: string) {
      calls.push(`setActiveAccount:${pubkey}`);
      failIfUnavailable();
      status = "active";
      activePubkey = pubkey;
      updatedAt += 100;
      return buildSession();
    },
    async removeAccount(pubkey: string) {
      calls.push(`removeAccount:${pubkey}`);
      failIfUnavailable();
      const idx = accounts.findIndex((a) => a.pubkey === pubkey);
      if (idx < 0) return { removed: false, session: buildSession() };
      accounts.splice(idx, 1);
      if (activePubkey === pubkey) {
        activePubkey = accounts.at(-1)?.pubkey ?? null;
        if (!activePubkey) status = "signed_out";
      }
      updatedAt += 100;
      return { removed: true, session: buildSession() };
    },
    async signOut() {
      calls.push("signOut");
      failIfUnavailable();
      status = "signed_out";
      activePubkey = null;
      updatedAt += 100;
      return buildSession();
    },
    createEventSigner(expectedPubkey: string) {
      return {
        method: "custom" as const,
        getPublicKey: async () => expectedPubkey,
        signEvent: async (draft: Parameters<typeof finalizeEvent>[0]) => {
          const sk = secrets.get(expectedPubkey);
          if (!sk) throw new Error("No secret for test signer");
          return finalizeEvent(draft, sk);
        },
        nip44Encrypt: async () => "enc",
        nip44Decrypt: async () => "dec",
      };
    },
    destroy() {
      calls.push("destroy");
    },
  } as unknown as SharedLoginClient;

  return {
    client,
    calls,
    setState(next: {
      status?: "active" | "signed_out";
      activePubkey?: string | null;
      updatedAt?: number;
      unavailable?: boolean;
    }) {
      if (next.status !== undefined) status = next.status;
      if (next.activePubkey !== undefined) activePubkey = next.activePubkey;
      if (next.updatedAt !== undefined) updatedAt = next.updatedAt;
      if (next.unavailable !== undefined) unavailable = next.unavailable;
    },
  };
}

describe("graph examples shared login", () => {
  it("enables shared login by default on graph.iris.to and keeps non-allowlisted origins off", () => {
    const storage = makeStorage();
    expect(isSharedLoginEnabledCore(storage, { origin: "https://graph.iris.to" })).toBe(true);
    expect(isSharedLoginEnabledCore(storage, { origin: "http://localhost:5173" })).toBe(false);
    expect(isSharedLoginEnabledCore(storage, { origin: "http://127.0.0.1:5173" })).toBe(false);
    expect(isSharedLoginEnabledCore(storage, { origin: "https://graph.hashtree.cc" })).toBe(false);
    expect(isSharedLoginEnabledCore(storage, { origin: "https://example.com" })).toBe(false);

    const optOut = applySharedLoginFlag({
      href: "https://graph.iris.to/?irisLogin=0",
      storage,
      stripParam: false,
    });
    expect(optOut.enabled).toBe(false);
    expect(isSharedLoginEnabledCore(storage, { origin: "https://graph.iris.to" })).toBe(false);

    const localStorageMap = makeStorage();
    const optIn = applySharedLoginFlag({
      href: "http://localhost:5173/?irisLogin=1",
      storage: localStorageMap,
      stripParam: false,
    });
    expect(optIn.enabled).toBe(true);
    expect(isSharedLoginEnabledCore(localStorageMap, { origin: "http://localhost:5173" })).toBe(true);
  });

  it("labels shared accounts as Iris Login and builds login.iris.to backup URLs", () => {
    expect(accountMethodLabel("shared")).toBe("Iris Login");
    expect(getSharedLoginOrigin()).toBe("https://login.iris.to");
    expect(getSharedLoginBackupUrl("npub1example", getSharedLoginOrigin())).toBe(
      "https://login.iris.to/#backup=npub1example"
    );
    expect(
      canWriteAccount({
        pubkey: "a".repeat(64),
        npub: "npub1example",
        method: "shared",
        createdAt: 1,
      })
    ).toBe(false);
  });

  it("wires nsec, read-only npub, extension, bunker, create, switch, sign-out and startup resolution", async () => {
    const storage = makeStorage();
    const fake = makeFakeClient();
    const helper = createSharedLoginAppHelper({
      defaultEnabled: true,
      storage,
      createClient: () => fake.client,
    });
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
    setSharedLoginForTests(helper);
    try {
      // 1. nsec imports into shared login without storing raw nsec in app localStorage
      const sk = generateSecretKey();
      const nsecPubkey = getPublicKey(sk);
      const nsecAccount = await authStore.signInWithKeyInput(nip19.nsecEncode(sk));
      expect(nsecAccount.method).toBe("shared");
      expect(nsecAccount.pubkey).toBe(nsecPubkey);
      expect(storage.getItem(ACCOUNTS_STORAGE_KEY)).toBe("[]");
      expect(fake.calls).toContain("importNsec");

      // 2. read-only npub stays local
      const roPubkey = getPublicKey(generateSecretKey());
      const roAccount = await authStore.signInWithKeyInput(nip19.npubEncode(roPubkey));
      expect(roAccount.method).toBe("npub");
      expect(roAccount.pubkey).toBe(roPubkey);

      // 3. NIP-07 extension registers in shared login
      const extPubkey = getPublicKey(generateSecretKey());
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
          nostr: {
            getPublicKey: async () => extPubkey,
            signEvent: async () => {
              throw new Error("unused");
            },
          },
        },
      });
      const extAccount = await authStore.signInWithExtension();
      expect(extAccount.method).toBe("shared");
      expect(extAccount.pubkey).toBe(extPubkey);
      expect(fake.calls).toContain(`registerExtensionAccount:${extPubkey}`);

      // 4. NIP-46 bunker requests full permissions and imports into shared login
      const remotePubkey = getPublicKey(generateSecretKey());
      const bunkerSignerPubkey = getPublicKey(generateSecretKey());
      sendRequestMock.mockResolvedValueOnce("ack");
      getPublicKeyMock.mockResolvedValueOnce(remotePubkey);
      const bunkerAccount = await authStore.signInWithBunker(
        `bunker://${bunkerSignerPubkey}?relay=wss%3A%2F%2Frelay.example&secret=once`
      );
      expect(sendRequestMock).toHaveBeenCalledWith("connect", [
        bunkerSignerPubkey,
        "once",
        SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS,
        JSON.stringify({ name: "Iris Social Graph" }),
      ]);
      expect(bunkerAccount.method).toBe("shared");
      expect(bunkerAccount.pubkey).toBe(remotePubkey);
      expect(fake.calls).toContain(`importRemoteSignerSession:${remotePubkey}`);

      // 5. createAccount delegates to shared login and signs kind 0
      const created = await authStore.createAccount("Graph User");
      expect(created.account.method).toBe("shared");
      expect(created.profileEvent?.kind).toBe(0);
      expect(fake.calls).toContain("createAccount");

      // 6. switchAccount updates per-app shared login selection
      authStore.switchAccount(nsecPubkey);
      expect(authStore.getSnapshot().activePubkey).toBe(nsecPubkey);
      expect(helper.readSelection()).toEqual({ kind: "shared", pubkey: nsecPubkey });

      // 7. signOut propagates to login.iris.to without deleting shared accounts
      authStore.signOut(nsecPubkey);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(authStore.getSnapshot().activePubkey).toBeNull();
      expect(helper.readSelection()).toEqual({ kind: "signed_out" });
      expect(fake.calls).toContain("signOut");

      // 8. startup resolution activates newer shared session after sign-out
      fake.setState({ status: "active", activePubkey: extPubkey, updatedAt: Date.now() + 5_000 });
      await authStore.hydrateSharedAccounts();
      expect(authStore.getSnapshot().activePubkey).toBe(extPubkey);

      // 9. startup resolution signs out when another app signs out globally
      fake.setState({ status: "signed_out", activePubkey: null, updatedAt: Date.now() + 10_000 });
      await authStore.hydrateSharedAccounts();
      expect(authStore.getSnapshot().activePubkey).toBeNull();

      // 9b. manual signInWithSharedLogin reactivates a saved Iris Login identity and syncs global active state
      const reactivated = await authStore.signInWithSharedLogin(nsecPubkey);
      expect(reactivated.method).toBe("shared");
      expect(reactivated.pubkey).toBe(nsecPubkey);
      expect(authStore.getSnapshot().activePubkey).toBe(nsecPubkey);
      expect(fake.calls).toContain(`setActiveAccount:${nsecPubkey}`);

      // 10. unavailable bridge falls back to local nsec storage
      fake.setState({ unavailable: true });
      await expect(authStore.signInWithSharedLogin()).rejects.toThrow(/login\.iris\.to/i);
      const localSk = generateSecretKey();
      const localAcc = await authStore.signInWithKeyInput(nip19.nsecEncode(localSk));
      expect(localAcc.method).toBe("nsec");
      expect(localAcc.nsec).toBe(nip19.nsecEncode(localSk));

      // 11. per-app shared account switch (syncGlobal: false) does NOT clobber global default
      fake.setState({ unavailable: false });
      const callsBeforeSwitch = fake.calls.length;
      const switched = await authStore.signInWithSharedLogin(extPubkey, undefined, { syncGlobal: false });
      expect(switched.pubkey).toBe(extPubkey);
      expect(authStore.getSnapshot().activePubkey).toBe(extPubkey);
      expect(fake.calls.slice(callsBeforeSwitch)).not.toContain(`setActiveAccount:${extPubkey}`);

      // 12. removing an inactive shared account calls sharedLogin.removeAccount and keeps active account
      const removedInactive = await authStore.removeSharedAccount(nsecPubkey);
      expect(removedInactive).toBe(true);
      expect(fake.calls).toContain(`removeAccount:${nsecPubkey}`);
      expect(authStore.getSnapshot().accounts.some((a) => a.pubkey === nsecPubkey)).toBe(false);
      expect(authStore.getSnapshot().activePubkey).toBe(extPubkey);

      // 12b. signOut on an inactive shared account delegates to removeSharedAccount (not a silent no-op)
      authStore.signOut(remotePubkey);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(fake.calls).toContain(`removeAccount:${remotePubkey}`);
      expect(authStore.getSnapshot().accounts.some((a) => a.pubkey === remotePubkey)).toBe(false);
      expect(authStore.getSnapshot().activePubkey).toBe(extPubkey);

      // 13. removing an inactive local account does not sign out active or shared login,
      // and signing out the last local account uses localOnly: true (no global signOut)
      authStore.switchAccount(localAcc.pubkey);
      const callsBeforeLocalSignOut = fake.calls.length;
      authStore.signOut(roAccount.pubkey);
      expect(authStore.getSnapshot().activePubkey).toBe(localAcc.pubkey);
      expect(fake.calls.slice(callsBeforeLocalSignOut)).not.toContain("signOut");

      authStore.signOut(localAcc.pubkey);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(authStore.getSnapshot().activePubkey).toBeNull();
      expect(helper.readSelection()).toEqual({ kind: "signed_out" });
      expect(fake.calls.slice(callsBeforeLocalSignOut)).not.toContain("signOut");
    } finally {
      setSharedLoginForTests(null);
    }
  });

  it("wires inactive shared removal, local-only sign-out cleanup, and per-app switch in UI components", () => {
    const modalSrc = readFileSync(new URL("../ui/SignInModal.svelte", import.meta.url), "utf8");
    const settingsSrc = readFileSync(new URL("../cards/SettingsPanel.svelte", import.meta.url), "utf8");
    const appSrc = readFileSync(new URL("../App.svelte", import.meta.url), "utf8");

    expect(modalSrc).toMatch(/handleSharedLogin\(account\.pubkey,\s*\{\s*syncGlobal:\s*false\s*\}\)/);
    expect(modalSrc).toMatch(/authStore\.removeSharedAccount\(account\.pubkey\)/);
    expect(modalSrc).toMatch(/account\.method !== "shared" \|\| isActive \|\| sharedLoginEnabled/);
    expect(settingsSrc).toMatch(/signInWithSharedLogin\(account\.pubkey,\s*undefined,\s*\{\s*syncGlobal:\s*false,?\s*\}\)/);
    expect(settingsSrc).toMatch(/account\.method !== "shared" \|\| isSharedLoginEnabled\(\)/);
    expect(appSrc).toMatch(/authStore\.removeSharedAccount\(account\.pubkey\)/);
    expect(appSrc).toMatch(/if \(isActive\) \{\s*handleSignedOutCleanup\(account\.pubkey\);/);
  });

  it("migrates legacy stored read-only npub accounts out of auth storage into view-as", () => {
    const roPk = getPublicKey(generateSecretKey());
    const realSk = generateSecretKey();
    const realPk = getPublicKey(realSk);

    const onlyReadOnly = partitionStoredAccountsForMigration(
      [
        {
          pubkey: roPk,
          npub: nip19.npubEncode(roPk),
          method: "npub",
          createdAt: 1,
        },
      ],
      roPk
    );
    expect(onlyReadOnly.changed).toBe(true);
    expect(onlyReadOnly.accounts).toEqual([]);
    expect(onlyReadOnly.activePubkey).toBeNull();
    expect(onlyReadOnly.migratedViewAsPubkey).toBe(roPk);

    const mixed = partitionStoredAccountsForMigration(
      [
        {
          pubkey: roPk,
          npub: nip19.npubEncode(roPk),
          method: "npub",
          createdAt: 1,
        },
        {
          pubkey: realPk,
          npub: nip19.npubEncode(realPk),
          method: "nsec",
          nsec: nip19.nsecEncode(realSk),
          createdAt: 2,
        },
      ],
      realPk
    );
    expect(mixed.changed).toBe(true);
    expect(mixed.accounts).toHaveLength(1);
    expect(mixed.accounts[0]?.pubkey).toBe(realPk);
    expect(mixed.activePubkey).toBe(realPk);
    expect(mixed.migratedViewAsPubkey).toBeNull();
  });
});
