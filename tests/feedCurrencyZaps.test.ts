import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { knownTipProvider } from "@iris/svelte-ui/tips";
import {
  extractEngagementActorPubkey,
  parseBolt11Sats as noteSats,
  summarizeNoteEngagements,
} from "../src/utils/noteParser";
import {
  extractEventActors,
  extractEventPreview,
  parseBolt11Sats as liveSats,
} from "../src/utils/liveActivityStream";
import {
  groupStableFeedPages,
  mergeFeedEventsWithoutViewportShift,
  resolveStableMediaAspectRatio,
} from "../src/utils/feedStability";
import {
  convertFiatToSats,
  convertSats,
  formatZapAmount,
  type ExchangeRateTable,
} from "../src/utils/exchangeRates";
import { settingsStore } from "../src/utils/settings";
import {
  getCachedLightningInfo,
  parseKind0Profile,
  clearFetchedLiveUsers,
} from "../src/utils/liveNostr";
import {
  buildZapCallbackUrl,
  createTipInvoice,
  decodeLnurlPayUrl,
  getLud16Endpoint,
  getZapEndpointUrl,
  lightningPaymentUrl,
  parseBolt11Millisats,
  tryPayWithWebLn,
} from "../src/utils/zaps";

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function encodeBech32(hrp: string, words: number[]): string {
  const hrpExpand = [
    ...[...hrp].map((c) => c.charCodeAt(0) >> 5),
    0,
    ...[...hrp].map((c) => c.charCodeAt(0) & 31),
  ];
  const values = [...hrpExpand, ...words, 0, 0, 0, 0, 0, 0];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ff_ffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((top >>> i) & 1) chk ^= BECH32_GEN[i]!;
    }
  }
  const polymod = (chk ^ 1) >>> 0;
  const checksum: number[] = [];
  for (let i = 0; i < 6; i++) {
    checksum.push((polymod >>> (5 * (5 - i))) & 31);
  }
  return `${hrp}1${[...words, ...checksum].map((w) => BECH32_CHARSET[w]).join("")}`;
}

function bytesToWords(bytes: Uint8Array): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}

function makeFakeBolt11(hrp: string): string {
  // Valid bech32 checksum with >= 50 chars total
  const words = new Array<number>(120).fill(0);
  words[0] = 1;
  return encodeBech32(hrp, words);
}

// Only synthetic payment data is used. No wallet, provider or relay is contacted.
function boundInvoice(description: string, hrp = "lnbc210n"): string {
  const hashWords = bytesToWords(createHash("sha256").update(description).digest());
  return encodeBech32(hrp, [
    0, 0, 0, 0, 0, 0, 1,
    BECH32_CHARSET.indexOf("p"), 1, 20, ...bytesToWords(new Uint8Array(32).fill(5)),
    BECH32_CHARSET.indexOf("h"), 1, 20, ...hashWords,
    ...new Array<number>(104).fill(0),
  ]);
}

const SAMPLE_RATES: ExchangeRateTable = {
  SAT: 100_000_000,
  BTC: 1,
  USD: 100_000, // 1,000 sats = $1.00
  EUR: 90_000,
  GBP: 80_000,
  CAD: 140_000,
  AUD: 150_000,
  JPY: 15_000_000,
  CHF: 90_000,
};

function makeEv(id: string, created_at: number) {
  return {
    id,
    created_at,
    pubkey: "a".repeat(64),
    kind: 1,
    tags: [],
    content: "",
    sig: "0".repeat(128),
  };
}

describe("feedStability", () => {
  it("never inserts or reorders items at or above viewport when frozen or loading older pages", () => {
    const existing = [makeEv("e3", 300), makeEv("e2", 200), makeEv("e1", 100)];

    // Loading older page: strictly older appends cleanly; newer/mid-stream items never splice above
    const olderRes = mergeFeedEventsWithoutViewportShift({
      existing,
      existingDeferred: [],
      incoming: [makeEv("e4", 400), makeEv("e2b", 250), makeEv("e0", 50), makeEv("e1", 100)],
      mode: "older",
      viewportFrozen: true,
    });
    expect(olderRes.events.map((e) => e.id)).toEqual(["e3", "e2", "e1", "e0"]);
    expect(olderRes.deferredNewer.map((e) => e.id)).toEqual(["e4", "e2b"]);

    // Viewport frozen during live refresh: newer item buffered instead of prepended; older still appends
    const liveRes = mergeFeedEventsWithoutViewportShift({
      existing: olderRes.events,
      existingDeferred: olderRes.deferredNewer,
      incoming: [makeEv("e5", 500), makeEv("e-1", 25)],
      mode: "live",
      viewportFrozen: true,
    });
    expect(liveRes.events.map((e) => e.id)).toEqual(["e3", "e2", "e1", "e0", "e-1"]);
    expect(liveRes.deferredNewer.map((e) => e.id)).toEqual(["e5", "e4", "e2b"]);

    // Initial load when not frozen sorts normally
    const initRes = mergeFeedEventsWithoutViewportShift({
      existing: [],
      existingDeferred: [],
      incoming: [makeEv("a", 100), makeEv("c", 300), makeEv("b", 200)],
      mode: "initial",
      viewportFrozen: false,
    });
    expect(initRes.events.map((e) => e.id)).toEqual(["c", "b", "a"]);
    expect(initRes.deferredNewer).toEqual([]);
  });

  it("preserves existing full feed page boundaries when new items flush at top", () => {
    const baseItems = Array.from({ length: 8 }, (_, i) => ({ key: `k${8 - i}` }));
    const first = groupStableFeedPages(baseItems, 4, new Set());
    expect(first.pages.map((p) => p.map((x) => x.key))).toEqual([
      ["k8", "k7", "k6", "k5"],
      ["k4", "k3", "k2", "k1"],
    ]);

    // Prepend 2 new posts at top: preserved page starts (`k8`, `k4`) stay intact!
    const nextItems = [{ key: "k10" }, { key: "k9" }, ...baseItems];
    const second = groupStableFeedPages(nextItems, 4, first.nextFullPageStarts);
    expect(second.pages.map((p) => p.map((x) => x.key))).toEqual([
      ["k10", "k9"],
      ["k8", "k7", "k6", "k5"],
      ["k4", "k3", "k2", "k1"],
    ]);
  });

  it("resolves deterministic media aspect ratios to prevent CLS", () => {
    expect(resolveStableMediaAspectRatio({ width: 1600, height: 900, isGrid: true })).toBe("1 / 1");
    expect(resolveStableMediaAspectRatio({ width: 1600, height: 900, isGrid: false })).toBe(
      "1.7778"
    );
    expect(resolveStableMediaAspectRatio({ width: 200, height: 1000, isGrid: false })).toBe("0.75");
    expect(resolveStableMediaAspectRatio({ width: 4000, height: 500, isGrid: false })).toBe("2.2");
    expect(resolveStableMediaAspectRatio({ isGrid: false })).toBe("16 / 10");
  });
});

describe("fiat default currency and exchangeRates", () => {
  it("defaults primaryCurrency to USD fiat and converts accurately", () => {
    settingsStore.resetAll();
    expect(settingsStore.getState().primaryCurrency).toBe("USD");
    expect(convertSats(1_000, "USD", SAMPLE_RATES)).toBeCloseTo(1, 6);
    expect(convertFiatToSats(1, "USD", SAMPLE_RATES)).toBe(1_000);
    expect(convertFiatToSats(5, "USD", SAMPLE_RATES)).toBe(5_000);
    expect(convertFiatToSats(0, "USD", SAMPLE_RATES)).toBeNull();
  });

  it("formats zap amounts in fiat by default and falls back cleanly for tiny zaps or offline", () => {
    expect(formatZapAmount(1_000, "USD", SAMPLE_RATES, { locale: "en-US" })).toBe("$1.00");
    expect(formatZapAmount(5_000, "EUR", SAMPLE_RATES, { locale: "en-US" })).toBe("€4.50");
    // 1 sat = $0.001 -> rounds to $0.00, so falls back to SAT
    expect(
      formatZapAmount(1, "USD", SAMPLE_RATES, { locale: "en-US", stripSatSuffix: true })
    ).toBe("1");
    // Offline (no rates) -> falls back to SAT
    expect(formatZapAmount(210, "USD", null, { locale: "en-US" })).toBe("210 SAT");
    // Explicit SAT currency
    expect(
      formatZapAmount(2_500, "SAT", SAMPLE_RATES, { locale: "en-US", stripSatSuffix: true })
    ).toBe("2.5K");
  });
});

describe("zaps LNURL, BOLT11, and kind-0 lightning cache", () => {
  it("resolves lud16 and bech32 lud06 endpoints and rejects insecure schemes", () => {
    expect(getLud16Endpoint("alice@example.com")).toBe(
      "https://example.com/.well-known/lnurlp/alice"
    );
    expect(getLud16Endpoint("lightning:bob@Example.ORG")).toBe(
      "https://example.org/.well-known/lnurlp/bob"
    );
    expect(getLud16Endpoint("not-an-address")).toBeNull();

    const lnurlHttps = encodeBech32(
      "lnurl",
      bytesToWords(new TextEncoder().encode("https://pay.example.com/lnurlp/alice"))
    );
    expect(decodeLnurlPayUrl(lnurlHttps)).toBe("https://pay.example.com/lnurlp/alice");

    const lnurlHttp = encodeBech32(
      "lnurl",
      bytesToWords(new TextEncoder().encode("http://evil.example.com/pay"))
    );
    expect(decodeLnurlPayUrl(lnurlHttp)).toBeNull();

    expect(getZapEndpointUrl({ lud16: "alice@example.com", lud06: lnurlHttps })).toBe(
      "https://example.com/.well-known/lnurlp/alice"
    );
    expect(getZapEndpointUrl({ lud06: lnurlHttps })).toBe("https://pay.example.com/lnurlp/alice");
    expect(lightningPaymentUrl("lightning:lnbc1test")).toBe("lightning:lnbc1test");
  });

  it("parses valid BOLT11 millisat amounts and rejects corrupted checksums", () => {
    const inv1000Sats = makeFakeBolt11("lnbc10u"); // 10u BTC = 1,000 sats = 1,000,000 msats
    expect(parseBolt11Millisats(inv1000Sats)).toBe(1_000_000);

    const inv21Sats = makeFakeBolt11("lnbc210n"); // 210n BTC = 21 sats = 21,000 msats
    expect(parseBolt11Millisats(inv21Sats)).toBe(21_000);

    for (const [hrp, sats] of [["lnbc210n", 21], ["lnbc15u", 1500], ["lnbc2m", 200_000]] as const) {
      const invoice = boundInvoice("sample", hrp);
      expect(noteSats(invoice)).toBe(sats);
      expect(liveSats(invoice)).toBe(sats);
    }

    // Tamper last char -> checksum fails
    const corrupted = `${inv1000Sats.slice(0, -1)}${inv1000Sats.endsWith("q") ? "p" : "q"}`;
    expect(parseBolt11Millisats(corrupted)).toBeNull();
  });

  it("builds safe callback URLs and rejects unsafe schemes or loopback escapes", () => {
    const ok = buildZapCallbackUrl(
      "https://pay.example.com/cb",
      "https://example.com/.well-known/lnurlp/alice",
      21_000,
      { comment: "great post!", commentAllowed: 5 }
    );
    const parsed = new URL(ok);
    expect(parsed.searchParams.get("amount")).toBe("21000");
    expect(parsed.searchParams.get("comment")).toBe("great");

    expect(() =>
      buildZapCallbackUrl(
        "http://127.0.0.1:8080/cb",
        "https://example.com/.well-known/lnurlp/alice",
        21_000
      )
    ).toThrow(/unsafe/i);
  });

  it("creates NIP-57 zap invoices and rejects mismatched BOLT11 invoice amounts", async () => {
    const recipient = "a".repeat(64);
    const nostrPubkey = "b".repeat(64);
    const eventId = "c".repeat(64);
    let validInvoice = "";
    let changedDescription = false;

    const requests: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push(url);
      if (url.includes("/.well-known/lnurlp/")) {
        return new Response(
          JSON.stringify({
            tag: "payRequest",
            callback: "https://example.com/lnurl/cb",
            minSendable: 1_000,
            maxSendable: 10_000_000,
            allowsNostr: true,
            nostrPubkey,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      const signedRequest = new URL(url).searchParams.get("nostr")!;
      validInvoice = boundInvoice(changedDescription ? signedRequest + " " : signedRequest, "lnbc10u");
      return new Response(JSON.stringify({ pr: validInvoice }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const res = await createTipInvoice({
      recipientPubKey: recipient,
      targetEvent: { id: eventId, kind: 1, pubkey: recipient },
      lightningInfo: { lud16: "alice@example.com" },
      amountSats: 1_000,
      comment: "Cheers!",
      relays: ["wss://relay.iris.to"],
      fetchImpl: mockFetch,
    });

    expect(res.invoice).toBe(validInvoice);
    expect(res.amountSats).toBe(1_000);
    expect(res.allowsNostr).toBe(true);
    expect(res.zapRequest?.kind).toBe(9734);
    expect(res.zapRequest?.content).toBe("Cheers!");
    expect(res.zapRequest?.tags).toContainEqual(["p", recipient]);
    expect(res.zapRequest?.tags).toContainEqual(["e", eventId]);
    expect(res.zapRequest?.tags).toContainEqual(["k", "1"]);
    expect(res.zapRequest?.tags).toContainEqual(["amount", "1000000"]);
    expect(requests).toHaveLength(2);

    // Mismatched invoice amount must be rejected!
    await expect(
      createTipInvoice({
        recipientPubKey: recipient,
        lightningInfo: { lud16: "alice@example.com" },
        amountSats: 21, // invoice encodes 1,000 sats, not 21
        relays: ["wss://relay.iris.to"],
        fetchImpl: mockFetch,
      })
    ).rejects.toThrow(/did not match/i);
    changedDescription = true;
    await expect(createTipInvoice({
      recipientPubKey: recipient,
      lightningInfo: { lud16: "alice@example.com" },
      amountSats: 1_000,
      relays: ["wss://relay.example.com"],
      fetchImpl: mockFetch,
    })).rejects.toThrow(/did not match/i);
  });

  it("checks raw metadata on direct tips before invoice display or browser payment", async () => {
    const metadata = '[ [ "text/plain", "café" ] ]';
    const options = {
      recipientPubKey: "e".repeat(64),
      lightningInfo: { lud16: "alice@example.com" },
      amountSats: 21,
    };
    let pr = boundInvoice(metadata);
    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/cb") {
        expect(url.searchParams.has("nostr")).toBe(false);
        return Response.json({ pr });
      }
      return Response.json({ tag: "payRequest", callback: "/cb?nostr=stale", metadata });
    };
    const create = () => createTipInvoice({ ...options, fetchImpl: mockFetch });
    const direct = await create();
    expect(direct.invoice).toBe(pr);
    expect(direct.allowsNostr).toBe(false);
    const webln = { enable: vi.fn(), sendPayment: vi.fn() };
    vi.stubGlobal("window", { webln });
    try {
      for (const rejected of [
        boundInvoice(JSON.stringify(JSON.parse(metadata))),
        makeFakeBolt11("lnbc210n"),
        boundInvoice(metadata, "lnbc211n"),
      ]) {
        pr = rejected;
        await expect(create()).rejects.toThrow(/did not match/i);
        await expect(tryPayWithWebLn({ ...direct, invoice: pr })).rejects.toThrow(/did not match/i);
      }
      expect(webln.enable).not.toHaveBeenCalled();
      expect(webln.sendPayment).not.toHaveBeenCalled();
      const cancelled = new AbortController();
      webln.enable.mockImplementationOnce(() => cancelled.abort());
      await expect(
        tryPayWithWebLn(direct, () => cancelled.signal.throwIfAborted())
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(webln.sendPayment).not.toHaveBeenCalled();
      expect((await tryPayWithWebLn(direct)).paid).toBe(true);
      expect(webln.sendPayment).toHaveBeenCalledExactlyOnceWith(direct.invoice);
    } finally {
      vi.unstubAllGlobals();
    }
    const missing = vi.fn(async () => Response.json({ tag: "payRequest", callback: "/cb" }));
    await expect(createTipInvoice({ ...options, fetchImpl: missing })).rejects.toThrow(/metadata/);
    expect(missing).toHaveBeenCalledTimes(1);
    await expect(createTipInvoice({ ...options, amountSats: 21.3, fetchImpl: missing })).rejects.toThrow(/amount/);
    expect(missing).toHaveBeenCalledTimes(1);
  });

  it("discards a late provider response when the target changes", async () => {
    const recipient = "f".repeat(64);
    const cancelled = new AbortController();
    const fetchImpl = vi.fn(async () => {
      cancelled.abort();
      return Response.json({
        tag: "payRequest",
        callback: "/cb",
        allowsNostr: true,
        nostrPubkey: "c".repeat(64),
      });
    });
    await expect(createTipInvoice({
      recipientPubKey: recipient,
      lightningInfo: { lud16: "old@example.com" },
      amountSats: 21,
      fetchImpl,
      assertCurrent: () => cancelled.signal.throwIfAborted(),
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(knownTipProvider(recipient)).toBeNull();
  });

  it("accepts only signed receipts from the current profile provider in counts and live previews", async () => {
    const recipient = "9".repeat(64);
    const noteId = "8".repeat(64);
    const secret = generateSecretKey();
    const provider = getPublicKey(secret);
    const profile = { lud16: "receiver@example.com" };
    clearFetchedLiveUsers();
    parseKind0Profile(recipient, JSON.stringify(profile), 5);
    const tip = await createTipInvoice({
      recipientPubKey: recipient,
      targetEvent: { id: noteId, pubkey: recipient, kind: 1 },
      lightningInfo: profile,
      amountSats: 21,
      comment: "great post!",
      relays: ["wss://relay.example.com"],
      fetchImpl: async (input) => {
        const description = new URL(String(input)).searchParams.get("nostr");
        return Response.json(description
          ? { pr: boundInvoice(description) }
          : { tag: "payRequest", callback: "/cb", allowsNostr: true, nostrPubkey: provider });
      },
    });
    const sender = tip.zapRequest!.pubkey;
    const receipt = (key = secret, description = tip.description, invoice = tip.invoice, time = 10) =>
      finalizeEvent({
        kind: 9735,
        content: "",
        created_at: time,
        tags: [
          ["p", recipient], ["P", sender], ["e", noteId],
          ["bolt11", invoice], ["description", description],
        ],
      }, key);
    const valid = receipt();
    const summarize = (events: typeof valid[], author = recipient) =>
      summarizeNoteEngagements([noteId], events, sender, () => false, new Map([[noteId, author]])).get(noteId)!;
    expect(knownTipProvider(recipient)).toBe(provider);
    expect(extractEngagementActorPubkey(valid)).toBe(sender);
    expect(extractEventActors(valid)).toEqual({ sender, mentions: [recipient] });
    expect(extractEventPreview(valid)).toMatchObject({ icon: "zap", text: "21 sats · great post!", zapSats: 21 });
    expect(summarize([valid, receipt(secret, tip.description, tip.invoice, 11)])).toMatchObject({
      zapCount: 1, zapSats: 21, viewerZapped: true,
    });
    expect(summarize([valid], "7".repeat(64)).zapCount).toBe(0);
    expect(summarizeNoteEngagements([noteId], [valid]).get(noteId)?.zapCount).toBe(0);
    const badRequest = JSON.stringify({ ...tip.zapRequest, sig: "0".repeat(128) });
    for (const bad of [
      receipt(generateSecretKey()),
      { ...valid, sig: "0".repeat(128) },
      receipt(secret, badRequest, boundInvoice(badRequest)),
      receipt(secret, tip.description, boundInvoice("wrong description")),
      receipt(secret, tip.description, boundInvoice(tip.description, "lnbc211n")),
    ]) {
      expect(extractEngagementActorPubkey(bad)).toBeNull();
      expect(extractEventActors(bad)).toEqual({ sender: "", mentions: [] });
      expect(extractEventPreview(bad).zapSats).toBeUndefined();
      expect(summarize([bad]).zapCount).toBe(0);
    }
    parseKind0Profile(recipient, "{}", 4);
    expect(knownTipProvider(recipient)).toBe(provider);
    parseKind0Profile(recipient, "{}", 6);
    expect(getCachedLightningInfo(recipient)).toBeNull();
    expect(knownTipProvider(recipient)).toBeNull();
    expect(summarize([valid]).zapCount).toBe(0);
    expect(extractEventActors(valid).sender).toBe("");
  });

  it("caches lud16/lud06 automatically when parsing kind-0 profile metadata", () => {
    clearFetchedLiveUsers();
    const pk = "d".repeat(64);
    const parsed = parseKind0Profile(
      pk,
      JSON.stringify({ name: "Alice", lud16: "alice@getalby.com" })
    );
    expect(parsed?.name).toBe("Alice");
    expect(getCachedLightningInfo(pk)).toEqual({ lud16: "alice@getalby.com", lud06: undefined });
  });
});
