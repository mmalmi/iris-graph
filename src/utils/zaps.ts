import {
  rememberTipProvider,
  resolveLightningEndpoint,
  validateLnurlUrl,
  verifyTipInvoice,
} from "@iris/svelte-ui/tips";
import type { NostrEvent } from "nostr-pubsub";
import {
  finalizeEvent,
  generateSecretKey,
  verifyEvent,
  type EventTemplate,
  type VerifiedEvent,
} from "nostr-tools/pure";
import { canWriteAccount, signAccountEvent, type GraphAccount } from "./auth";
import type { ExchangeRateCurrency } from "./exchangeRates";
import type { LightningProfileInfo } from "./liveNostr";
import { settingsStore } from "./settings";

export { lightningPaymentUrl, parseBolt11Millisats } from "@iris/svelte-ui/tips";

export const DEFAULT_ZAP_SATS = 21;
export const MAX_ZAP_SATS = 10_000_000;
export const MAX_ZAP_COMMENT_LENGTH = 280;
export const ZAP_SATS_PRESETS = [21, 100, 500, 1_000, 5_000, 10_000] as const;
export const ZAP_FIAT_PRESETS_STANDARD = [0.1, 0.5, 1, 5, 10, 21] as const;
export const ZAP_FIAT_PRESETS_JPY = [20, 100, 200, 500, 1_000, 2_000] as const;

const LNURL_FETCH_TIMEOUT_MS = 10_000;
const MAX_LNURL_JSON_BYTES = 64 * 1024;
const HEX_64 = /^[0-9a-f]{64}$/i;

interface LnurlPayMetadata {
  tag?: unknown;
  callback?: unknown;
  metadata?: unknown;
  minSendable?: unknown;
  maxSendable?: unknown;
  allowsNostr?: unknown;
  nostrPubkey?: unknown;
  commentAllowed?: unknown;
  status?: unknown;
  reason?: unknown;
}

interface LnurlInvoiceResponse {
  pr?: unknown;
  status?: unknown;
  reason?: unknown;
}

interface WebLnProvider {
  enable?: () => Promise<void>;
  sendPayment: (invoice: string) => Promise<unknown>;
}

type WebLnWindow = Window & {
  webln?: WebLnProvider;
};

export interface TipInvoiceResult {
  invoice: string;
  description: string;
  amountSats: number;
  amountMillisats: number;
  endpointUrl: string;
  callbackUrl: string;
  allowsNostr: boolean;
  zapRequest: VerifiedEvent | null;
}

export function getFiatPresetsForCurrency(currency: ExchangeRateCurrency): readonly number[] {
  return currency === "JPY" ? ZAP_FIAT_PRESETS_JPY : ZAP_FIAT_PRESETS_STANDARD;
}

function stripLightningScheme(value: string): string {
  return value.trim().replace(/^lightning:/i, "").trim();
}

function readNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function decodeLnurlPayUrl(value: string | null | undefined): string | null {
  return resolveLightningEndpoint({ lud06: value });
}

export function getLud16Endpoint(value: string | null | undefined): string | null {
  return resolveLightningEndpoint({ lud16: value });
}

export function getZapEndpointUrl(info: LightningProfileInfo | null | undefined): string | null {
  return resolveLightningEndpoint(info);
}

export function buildZapCallbackUrl(
  callbackUrl: string,
  endpointUrl: string,
  amountMillisats: number,
  options?: {
    zapRequest?: VerifiedEvent | null;
    comment?: string;
    commentAllowed?: number;
  }
): string {
  const callback = validateLnurlUrl(new URL(callbackUrl, endpointUrl).href);
  if (!callback) {
    throw new Error("Lightning address returned an unsafe callback URL.");
  }
  callback.searchParams.delete("nostr");
  callback.searchParams.set("amount", `${amountMillisats}`);
  if (options?.zapRequest) {
    callback.searchParams.set("nostr", JSON.stringify(options.zapRequest));
  } else if (options?.comment && options.commentAllowed && options.commentAllowed > 0) {
    callback.searchParams.set("comment", options.comment.slice(0, options.commentAllowed));
  }
  return callback.toString();
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The request timed out.", "AbortError");
  }
}

async function readLnurlJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const declared = response.headers.get("content-length")?.trim();
  if (declared && /^\d+$/.test(declared) && Number(declared) > MAX_LNURL_JSON_BYTES) {
    throw new Error("LNURL service response is too large.");
  }

  const reader = response.body?.getReader();
  if (!reader) {
    try {
      return (await response.json()) as unknown;
    } catch {
      return null;
    }
  }

  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      throwIfAborted(signal);
      const { done, value } = await reader.read();
      throwIfAborted(signal);
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > MAX_LNURL_JSON_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw new Error("LNURL service response is too large.");
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  const body = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    return null;
  }
}

async function fetchLnurlJson<T>(url: string, fetchImpl: typeof fetch = fetch): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), LNURL_FETCH_TIMEOUT_MS);

  try {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      headers: { accept: "application/json" },
    });
    const payload = await readLnurlJson(response, controller.signal);
    const status =
      payload && typeof payload === "object" ? (payload as { status?: unknown }).status : null;
    if (status === "ERROR") {
      const reason = (payload as { reason?: unknown }).reason;
      throw new Error(
        typeof reason === "string" && reason.trim()
          ? reason
          : "Lightning service rejected the request."
      );
    }
    if (!response.ok) {
      throw new Error(`Lightning service returned HTTP ${response.status}.`);
    }
    if (!payload || typeof payload !== "object") {
      throw new Error("Lightning service returned invalid JSON.");
    }
    return payload as T;
  } finally {
    clearTimeout(timeout);
  }
}

export async function createZapRequestEvent(options: {
  recipientPubKey: string;
  targetEvent?: Pick<NostrEvent, "id" | "kind" | "pubkey"> | null;
  amountMillisats: number;
  relays: readonly string[];
  lnurl?: string;
  comment?: string;
  account?: GraphAccount | null;
}): Promise<VerifiedEvent> {
  const recipient = options.recipientPubKey.trim().toLowerCase();
  if (!HEX_64.test(recipient)) {
    throw new Error("Invalid recipient public key.");
  }
  const relays = options.relays.filter((r) => typeof r === "string" && r.startsWith("ws"));
  const tags: string[][] = [
    ["relays", ...(relays.length > 0 ? relays : settingsStore.getActiveRelays())],
    ["amount", `${options.amountMillisats}`],
    ["p", recipient],
  ];
  if (options.lnurl) {
    tags.push(["lnurl", options.lnurl]);
  }
  if (options.targetEvent?.id && HEX_64.test(options.targetEvent.id)) {
    tags.push(["e", options.targetEvent.id.toLowerCase()]);
    if (typeof options.targetEvent.kind === "number") {
      tags.push(["k", `${options.targetEvent.kind}`]);
    }
  }
  const content = (options.comment ?? "").trim().slice(0, MAX_ZAP_COMMENT_LENGTH);
  const draft: EventTemplate = {
    kind: 9734,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content,
  };

  if (options.account && canWriteAccount(options.account)) {
    const expectedTags = JSON.stringify(tags);
    const signed = await signAccountEvent(options.account, draft);
    // Verify the exact data going on the wire, without a signer's cached verification flag.
    const wire = JSON.parse(JSON.stringify(signed));
    if (
      wire.kind !== 9734 ||
      wire.pubkey !== options.account.pubkey.toLowerCase() ||
      wire.content !== content ||
      JSON.stringify(wire.tags) !== expectedTags ||
      !verifyEvent(wire)
    ) {
      throw new Error("The signed request did not match the requested tip.");
    }
    return wire;
  }
  // Signed-out or read-only visitors can still send an anonymous NIP-57 zap.
  return finalizeEvent(draft, generateSecretKey());
}

export async function createTipInvoice(options: {
  recipientPubKey: string;
  targetEvent?: Pick<NostrEvent, "id" | "kind" | "pubkey"> | null;
  lightningInfo: LightningProfileInfo | null | undefined;
  amountSats: number;
  comment?: string;
  relays?: readonly string[];
  account?: GraphAccount | null;
  fetchImpl?: typeof fetch;
  assertCurrent?: () => void;
}): Promise<TipInvoiceResult> {
  const lightningInfo = { ...options.lightningInfo };
  const endpointUrl = getZapEndpointUrl(lightningInfo);
  if (!endpointUrl) {
    throw new Error("This user does not have a Lightning address configured.");
  }

  const recipient = options.recipientPubKey.trim().toLowerCase();
  const targetEvent = options.targetEvent ? { ...options.targetEvent } : null;
  if (
    !HEX_64.test(recipient) ||
    (targetEvent && (!HEX_64.test(targetEvent.id) || targetEvent.pubkey.toLowerCase() !== recipient))
  ) {
    throw new Error("The tip recipient does not match the target.");
  }
  const amountSats = options.amountSats;
  if (!Number.isSafeInteger(amountSats) || amountSats <= 0 || amountSats > MAX_ZAP_SATS) {
    throw new Error("Enter a valid tip amount.");
  }
  const amountMillisats = amountSats * 1000;
  const fetchImpl = options.fetchImpl ?? fetch;

  options.assertCurrent?.();
  const metadata = await fetchLnurlJson<LnurlPayMetadata>(endpointUrl, fetchImpl);
  options.assertCurrent?.();
  if (metadata.tag !== "payRequest") {
    throw new Error("Lightning address is not a pay endpoint.");
  }
  if (typeof metadata.callback !== "string" || !metadata.callback.trim()) {
    throw new Error("Lightning address is missing a callback URL.");
  }

  const minSendable = readNumber(metadata.minSendable);
  const maxSendable = readNumber(metadata.maxSendable);
  if (minSendable !== null && amountMillisats < minSendable) {
    throw new Error(`Minimum tip is ${Math.ceil(minSendable / 1000).toLocaleString()} sats.`);
  }
  if (maxSendable !== null && amountMillisats > maxSendable) {
    throw new Error(`Maximum tip is ${Math.floor(maxSendable / 1000).toLocaleString()} sats.`);
  }

  const allowsNostr = Boolean(rememberTipProvider(recipient, lightningInfo, metadata));
  if (metadata.allowsNostr === true && !allowsNostr) {
    throw new Error("Lightning address did not provide a valid tip signer.");
  }

  const trimmedComment = (options.comment ?? "").trim().slice(0, MAX_ZAP_COMMENT_LENGTH);
  const lnurlTag = stripLightningScheme(
    lightningInfo.lud16 || lightningInfo.lud06 || endpointUrl
  );

  const zapRequest = allowsNostr
    ? await createZapRequestEvent({
        recipientPubKey: recipient,
        targetEvent,
        amountMillisats,
        relays: options.relays ?? settingsStore.getActiveRelays(),
        lnurl: lnurlTag,
        comment: trimmedComment,
        account: options.account,
      })
    : null;

  const commentAllowed = readNumber(metadata.commentAllowed) ?? 0;
  const callbackUrl = buildZapCallbackUrl(metadata.callback, endpointUrl, amountMillisats, {
    zapRequest,
    comment: trimmedComment,
    commentAllowed,
  });

  // Bind to the bytes transmitted, without reserializing either the request or LNURL metadata.
  const description = zapRequest ? new URL(callbackUrl).searchParams.get("nostr") : metadata.metadata;
  if (typeof description !== "string" || !description.trim()) {
    throw new Error("Lightning address is missing payment metadata.");
  }
  options.assertCurrent?.();
  const invoiceResponse = await fetchLnurlJson<LnurlInvoiceResponse>(callbackUrl, fetchImpl);
  options.assertCurrent?.();
  const invoice = verifyTipInvoice(invoiceResponse.pr, amountMillisats, description);
  if (!invoice) {
    throw new Error("Lightning invoice did not match the requested tip.");
  }

  return {
    invoice,
    description,
    amountSats,
    amountMillisats,
    endpointUrl,
    callbackUrl,
    allowsNostr,
    zapRequest,
  };
}

export function hasWebLnProvider(): boolean {
  if (typeof window === "undefined") return false;
  const webln = (window as WebLnWindow).webln;
  return Boolean(webln && typeof webln.sendPayment === "function");
}

export async function tryPayWithWebLn(
  tip: Pick<TipInvoiceResult, "invoice" | "description" | "amountSats">,
  assertCurrent?: () => void
): Promise<{ paid: boolean; fallbackReason?: string }> {
  assertCurrent?.();
  const invoice = verifyTipInvoice(tip.invoice, tip.amountSats * 1000, tip.description);
  if (!invoice) throw new Error("Lightning invoice did not match the requested tip.");
  if (typeof window === "undefined") return { paid: false };
  const webln = (window as WebLnWindow).webln;
  if (!webln || typeof webln.sendPayment !== "function") {
    return { paid: false };
  }
  try {
    if (typeof webln.enable === "function") {
      await webln.enable();
    }
    assertCurrent?.();
    await webln.sendPayment(invoice);
    return { paid: true };
  } catch (err) {
    assertCurrent?.();
    const msg = err instanceof Error ? err.message.trim() : "";
    return {
      paid: false,
      fallbackReason: msg || "Browser wallet did not complete payment — scan or copy below.",
    };
  }
}
