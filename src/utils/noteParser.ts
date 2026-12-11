import { encodeNote } from "@iris/nostr-content/bech32";
import {
  createNoteEmbedFromImeta,
  formatLinkLabel as formatSharedLinkLabel,
  safeExternalUrl,
  type NoteEmbed,
} from "@iris/nostr-content/embeds";
import {
  extractCustomEmojiMap,
  extractReactionDisplay,
  type ReactionDisplay,
} from "@iris/nostr-content/emoji";
import { tokenizeNostrContent } from "@iris/nostr-content/parser";
import { buildContentReferenceTags, shortenNostrBech32 } from "@iris/nostr-content/references";
import * as nip19 from "nostr-tools/nip19";

export { extractCustomEmojiMap, extractReactionDisplay, type ReactionDisplay };

export type NoteSegment =
  | { type: "text"; text: string }
  | { type: "mention"; pubkey: string; bech32: string }
  | {
      type: "event-ref";
      bech32: string;
      entityType: "note" | "nevent" | "naddr";
      eventId?: string;
      pubkey?: string;
      kind?: number;
      identifier?: string;
      author?: string;
      relays?: string[];
      irisUrl: string;
      label: string;
    }
  | { type: "link"; url: string; label: string }
  | { type: "hashtag"; tag: string }
  | { type: "custom-emoji"; shortcode: string; url: string };

export interface NoteMediaMetadata {
  sha256?: string;
  fallbackUrls?: string[];
  blurhash?: string;
  width?: number;
  height?: number;
  alt?: string;
  isHashtree?: boolean;
  filename?: string;
}

export type NoteMedia = NoteMediaMetadata &
  (
    | { kind: "image"; url: string }
    | { kind: "video"; url: string }
    | { kind: "audio"; url: string }
    | { kind: "youtube"; url: string; embedUrl: string; label: string }
    | { kind: "file"; url: string; filename: string; isHashtree: true }
  );

export interface LongformMetadata {
  title: string;
  summary: string | null;
  image: string | null;
}

export interface ParsedNoteContent {
  segments: NoteSegment[];
  media: NoteMedia[];
}

export interface ParseNoteContentOptions {
  /** Lift inline media/embed URLs into `media` (default `true`; `false` for profile bios). */
  liftMedia?: boolean;
}

const MAX_NOTE_MEDIA = 6;
const LONGFORM_KINDS = new Set([30023, 30024]);
const NSFW_HASHTAG_RE = /(?:^|[^\p{L}\p{N}_])#nsfw(?![\p{L}\p{N}_])/iu;

function noteEmbedToMedia(embed: NoteEmbed): NoteMedia {
  const meta: NoteMediaMetadata = {
    ...(embed.sha256 ? { sha256: embed.sha256 } : {}),
    ...(embed.fallbackUrls && embed.fallbackUrls.length > 0
      ? { fallbackUrls: embed.fallbackUrls }
      : {}),
    ...(embed.blurhash ? { blurhash: embed.blurhash } : {}),
    ...(embed.width !== undefined && embed.height !== undefined
      ? { width: embed.width, height: embed.height }
      : {}),
    ...(embed.kind !== "youtube" && embed.label ? { alt: embed.label } : {}),
    ...(embed.isHashtree ? { isHashtree: true } : {}),
    ...(embed.filename ? { filename: embed.filename } : {}),
  };

  if (embed.kind === "youtube") {
    return {
      ...meta,
      kind: "youtube",
      url: embed.url,
      embedUrl: embed.embedUrl,
      label: embed.label,
    };
  }
  if (embed.kind === "file") {
    return {
      ...meta,
      kind: "file",
      url: embed.url,
      filename: embed.filename,
      isHashtree: true,
    };
  }
  return {
    ...meta,
    kind: embed.kind,
    url: embed.url,
  };
}

export function parseNoteContent(
  content: string,
  tags?: readonly string[][],
  options: ParseNoteContentOptions = {}
): ParsedNoteContent {
  const liftMedia = options.liftMedia ?? true;
  const segments: NoteSegment[] = [];
  const media: NoteMedia[] = [];
  const seenMedia = new Set<string>();

  const pushRawText = (text: string) => {
    if (!text) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      segments.push({ type: "text", text });
    }
  };

  const tokens = tokenizeNostrContent(content, {
    tags,
    allowBareReferences: false,
    allowHashtreeAttachments: liftMedia,
    allowCustomEmoji: true,
    allowHashtags: true,
  });

  for (const token of tokens) {
    if (token.type === "text") {
      pushRawText(token.text);
    } else if (token.type === "mention") {
      segments.push({ type: "mention", pubkey: token.pubkey, bech32: token.bech32 });
    } else if (token.type === "event-ref") {
      const irisTarget =
        token.entityType === "nevent" && token.eventId ? encodeNote(token.eventId) : token.bech32;
      segments.push({
        type: "event-ref",
        bech32: token.bech32,
        entityType: token.entityType,
        ...(token.eventId ? { eventId: token.eventId } : {}),
        ...(token.pubkey ? { pubkey: token.pubkey } : {}),
        ...(token.kind !== undefined ? { kind: token.kind } : {}),
        ...(token.identifier !== undefined ? { identifier: token.identifier } : {}),
        ...(token.author ? { author: token.author } : {}),
        ...(token.relays && token.relays.length > 0 ? { relays: token.relays } : {}),
        irisUrl: `https://social.iris.to/${irisTarget}`,
        label: shortenNostrBech32(irisTarget, 10, 6),
      });
    } else if (token.type === "url") {
      if (liftMedia && token.embed && media.length < MAX_NOTE_MEDIA) {
        if (!seenMedia.has(token.url)) {
          seenMedia.add(token.url);
          media.push(noteEmbedToMedia(token.embed));
        }
      } else {
        segments.push({
          type: "link",
          url: token.url,
          label: formatSharedLinkLabel(token.url, { maxLength: 42, stripWww: true }),
        });
      }
    } else if (token.type === "hashtag") {
      segments.push({ type: "hashtag", tag: token.tag });
    } else if (token.type === "emoji") {
      segments.push({ type: "custom-emoji", shortcode: token.shortcode, url: token.url });
    } else if (token.type === "timestamp") {
      pushRawText(token.raw);
    }
  }

  // Collapse excess blank lines left behind when media URLs were lifted out of text
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.type === "text") {
      seg.text = seg.text.replace(/\n{3,}/g, "\n\n");
    }
  }
  while (segments.length > 0 && segments[0].type === "text" && !segments[0].text.trim()) {
    segments.shift();
  }
  while (segments.length > 0) {
    const last = segments[segments.length - 1];
    if (last.type === "text" && !last.text.trim()) {
      segments.pop();
    } else {
      break;
    }
  }
  if (segments.length > 0 && segments[0].type === "text") {
    segments[0].text = segments[0].text.replace(/^\s+/, "");
  }
  if (segments.length > 0) {
    const last = segments[segments.length - 1];
    if (last.type === "text") {
      last.text = last.text.replace(/\s+$/, "");
    }
  }

  return { segments, media };
}

export function isReplyEvent(tags: readonly string[][] | undefined): boolean {
  if (!Array.isArray(tags)) return false;
  for (const tag of tags) {
    if (tag[0] === "e" && tag[1] && tag[3] !== "mention") {
      return true;
    }
  }
  return false;
}

const HEX_64 = /^[0-9a-f]{64}$/i;

/**
 * Extract media embeds + NIP-92 metadata (`blurhash`, `dim`, `alt`, `x`/sha256, `fallback`)
 * from `imeta` tags (supports standard multi-field, compact single-field, and Hashtree attachments).
 */
export function extractImetaMedia(tags: readonly string[][] | undefined): NoteMedia[] {
  if (!Array.isArray(tags)) return [];
  const media: NoteMedia[] = [];
  const seen = new Set<string>();
  for (const tag of tags) {
    const embed = createNoteEmbedFromImeta(tag);
    if (!embed) continue;
    if (!embed.isHashtree && !/^https?:\/\//i.test(embed.url)) continue;
    if (seen.has(embed.url)) continue;
    seen.add(embed.url);
    media.push(noteEmbedToMedia(embed));
    if (media.length >= MAX_NOTE_MEDIA) break;
  }
  return media;
}

export function mergeNoteMedia(primary: NoteMedia[], extra: NoteMedia[]): NoteMedia[] {
  if (extra.length === 0) return primary;
  if (primary.length === 0) return extra.slice(0, MAX_NOTE_MEDIA);
  const extraByUrl = new Map<string, NoteMedia>();
  for (const item of extra) {
    if (!extraByUrl.has(item.url)) extraByUrl.set(item.url, item);
  }
  const seen = new Set<string>();
  const out: NoteMedia[] = primary.map((item): NoteMedia => {
    seen.add(item.url);
    const meta = extraByUrl.get(item.url);
    if (!meta) return item;
    const sharedMeta = {
      sha256: item.sha256 ?? meta.sha256,
      fallbackUrls: item.fallbackUrls ?? meta.fallbackUrls,
      blurhash: item.blurhash ?? meta.blurhash,
      width: item.width ?? meta.width,
      height: item.height ?? meta.height,
      alt: item.alt ?? meta.alt,
    };
    if (item.kind === "file") {
      return {
        ...item,
        ...sharedMeta,
        filename: item.filename,
        isHashtree: true,
      };
    }
    return {
      ...item,
      ...sharedMeta,
      isHashtree: item.isHashtree ?? meta.isHashtree,
      filename: item.filename ?? meta.filename,
    };
  });
  for (const item of extra) {
    if (out.length >= MAX_NOTE_MEDIA) break;
    if (!seen.has(item.url)) {
      seen.add(item.url);
      out.push(item);
    }
  }
  return out;
}

export function isLongformEvent(event: { kind?: number } | null | undefined): boolean {
  return typeof event?.kind === "number" && LONGFORM_KINDS.has(event.kind);
}

export function getLongformMetadata(
  event: { kind?: number; tags?: readonly string[][] } | null | undefined
): LongformMetadata | null {
  if (!event || !isLongformEvent(event)) return null;
  const findTag = (name: string): string | null => {
    if (!Array.isArray(event.tags)) return null;
    for (const tag of event.tags) {
      if (tag[0] === name && typeof tag[1] === "string" && tag[1].trim()) {
        return tag[1].trim();
      }
    }
    return null;
  };
  const title = findTag("title") || "Longform post";
  const summary = findTag("summary");
  const rawImage = findTag("image");
  const image = rawImage && safeExternalUrl(rawImage) ? rawImage : null;
  return { title, summary, image };
}

export function getSensitiveMediaWarning(
  event: { content?: string; tags?: readonly string[][] } | null | undefined
): string | null {
  if (!event) return null;
  if (Array.isArray(event.tags)) {
    for (const tag of event.tags) {
      if (tag[0]?.toLowerCase() === "content-warning") {
        return tag[1]?.trim() || "Sensitive media";
      }
    }
    for (const tag of event.tags) {
      if (tag[0]?.toLowerCase() === "t" && tag[1]?.trim().toLowerCase() === "nsfw") {
        return "Sensitive media";
      }
    }
  }
  if (typeof event.content === "string" && NSFW_HASHTAG_RE.test(event.content)) {
    return "Sensitive media";
  }
  return null;
}

const eventMediaCache = new WeakMap<object, readonly NoteMedia[]>();

/**
 * Extract and cache deduplicated media embeds for a Nostr event
 * (combining lifted content URLs, YouTube, audio, Hashtree attachments, NIP-92 `imeta`
 * metadata, and NIP-23 longform cover images).
 */
export function getEventMedia(event: {
  content: string;
  tags?: readonly string[][];
  kind?: number;
}): readonly NoteMedia[] {
  const cached = eventMediaCache.get(event);
  if (cached !== undefined) return cached;
  const parsed = parseNoteContent(event.content, event.tags);
  const longform = getLongformMetadata(event);
  const primary: NoteMedia[] =
    longform?.image && !parsed.media.some((m) => m.url === longform.image)
      ? ([{ kind: "image" as const, url: longform.image, alt: longform.title }, ...parsed.media]).slice(
          0,
          MAX_NOTE_MEDIA
        )
      : parsed.media;
  const media = mergeNoteMedia(primary, extractImetaMedia(event.tags));
  eventMediaCache.set(event, media);
  return media;
}

export function eventHasMedia(event: {
  content: string;
  tags?: readonly string[][];
  kind?: number;
}): boolean {
  return getEventMedia(event).length > 0;
}

/**
 * Extract the target event ID from a kind 6/16 repost or kind 7 reaction's `e` tags.
 * Uses the last valid 64-hex `e` tag per NIP-25 (also matches single-`e` NIP-18 reposts).
 */
export function extractReferencedEventId(tags: readonly string[][] | undefined): string | null {
  if (!Array.isArray(tags)) return null;
  let lastId: string | null = null;
  for (const tag of tags) {
    if (tag[0] === "e" && typeof tag[1] === "string" && HEX_64.test(tag[1])) {
      lastId = tag[1].toLowerCase();
    }
  }
  return lastId;
}

export interface EmbeddedRepostEvent {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  content: string;
  tags: string[][];
  sig: string;
}

/**
 * Safely parse an embedded Nostr event JSON payload from a kind 6/16 repost event.
 */
export function extractEmbeddedRepostEvent(event: {
  kind: number;
  content: string;
}): EmbeddedRepostEvent | null {
  if (event.kind !== 6 && event.kind !== 16) return null;
  const raw = event.content?.trim();
  if (!raw || !raw.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.id !== "string" ||
      !HEX_64.test(rec.id) ||
      typeof rec.pubkey !== "string" ||
      !HEX_64.test(rec.pubkey) ||
      typeof rec.kind !== "number" ||
      typeof rec.created_at !== "number" ||
      typeof rec.content !== "string" ||
      !Array.isArray(rec.tags)
    ) {
      return null;
    }
    const tags: string[][] = [];
    for (const t of rec.tags) {
      if (Array.isArray(t)) {
        tags.push(t.map((v) => String(v)));
      }
    }
    return {
      id: rec.id.toLowerCase(),
      pubkey: rec.pubkey.toLowerCase(),
      kind: rec.kind,
      created_at: rec.created_at,
      content: rec.content,
      tags,
      sig: typeof rec.sig === "string" ? rec.sig : "",
    };
  } catch {
    return null;
  }
}

export function formatRelativeNoteTime(
  createdAtSec: number,
  nowSec = Math.floor(Date.now() / 1000)
): string {
  const diff = Math.max(0, nowSec - createdAtSec);
  if (diff < 45) return "now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d`;
  try {
    const d = new Date(createdAtSec * 1000);
    const sameYear = d.getFullYear() === new Date(nowSec * 1000).getFullYear();
    return d.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      ...(sameYear ? {} : { year: "numeric" }),
    });
  } catch {
    return "";
  }
}

export function buildIrisNoteUrl(event: { id: string; pubkey?: string; kind?: number }): string {
  try {
    return `https://social.iris.to/${nip19.noteEncode(event.id.trim().toLowerCase())}`;
  } catch {
    return `https://social.iris.to/${event.id}`;
  }
}

/**
 * Resolve the direct parent event ID of a NIP-10 / NIP-22 reply event.
 * Prefers explicit `"reply"` marker, falls back to `"root"` marker, then last non-mention `e` tag.
 */
export function getDirectReplyTargetId(tags: readonly string[][] | undefined): string | null {
  if (!Array.isArray(tags)) return null;
  let replyMarked: string | null = null;
  let rootMarked: string | null = null;
  let lastPositional: string | null = null;
  for (const tag of tags) {
    if (tag[0] !== "e" || typeof tag[1] !== "string" || !HEX_64.test(tag[1])) continue;
    const marker = tag[3];
    if (marker === "mention") continue;
    const id = tag[1].toLowerCase();
    if (marker === "reply") {
      replyMarked = id;
    } else if (marker === "root") {
      rootMarked = id;
    } else {
      lastPositional = id;
    }
  }
  return replyMarked ?? rootMarked ?? lastPositional;
}

/**
 * Extract the NIP-10 root event ID of a note (if it is already part of a thread).
 */
export function getThreadRootEventId(tags: readonly string[][] | undefined): string | null {
  if (!Array.isArray(tags)) return null;
  let firstPositional: string | null = null;
  for (const tag of tags) {
    if (tag[0] !== "e" || typeof tag[1] !== "string" || !HEX_64.test(tag[1])) continue;
    if (tag[3] === "mention") continue;
    const id = tag[1].toLowerCase();
    if (tag[3] === "root") return id;
    if (firstPositional === null) firstPositional = id;
  }
  return firstPositional;
}

/**
 * Parse satoshi amount from a BOLT11 Lightning invoice string (used in NIP-57 kind 9735 zap receipts).
 */
export function parseBolt11Sats(bolt11: string): number {
  const match = /^ln(?:bc|tb|bcrt)(\d+)([munp])?/i.exec(bolt11.trim());
  if (!match) return 0;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  const unit = match[2]?.toLowerCase();
  if (!unit) return Math.round(amount * 100_000_000);
  if (unit === "m") return Math.round(amount * 100_000);
  if (unit === "u") return Math.round(amount * 100);
  if (unit === "n") return Math.round(amount * 0.1);
  if (unit === "p") return Math.round(amount * 0.0001);
  return 0;
}

const compactStatInt = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 0,
});
const compactStatDec = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
});

export function formatCompactStat(value: number): string {
  const safe = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  return (safe >= 1000 ? compactStatDec : compactStatInt).format(safe);
}

export interface EngagementNostrEvent {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  content: string;
  tags: string[][];
  sig: string;
}

export interface NoteEngagementSummary {
  replyCount: number;
  repostCount: number;
  reactionCount: number;
  zapCount: number;
  zapSats: number;
  viewerReacted: boolean;
  viewerReactionContent?: string;
  viewerReactionShortcode?: string;
  viewerReactionEmojiUrl?: string;
  viewerReposted: boolean;
  viewerZapped: boolean;
  replyEvents: EngagementNostrEvent[];
  reactionAuthors: string[];
  repostAuthors: string[];
  zapReceiptIds: string[];
}

export const EMPTY_NOTE_ENGAGEMENT: NoteEngagementSummary = {
  replyCount: 0,
  repostCount: 0,
  reactionCount: 0,
  zapCount: 0,
  zapSats: 0,
  viewerReacted: false,
  viewerReposted: false,
  viewerZapped: false,
  replyEvents: [],
  reactionAuthors: [],
  repostAuthors: [],
  zapReceiptIds: [],
};

function extractZapSenderPubkey(ev: Pick<EngagementNostrEvent, "tags">): string | null {
  let desc: string | null = null;
  for (const tag of ev.tags) {
    if (tag[0] === "P" && typeof tag[1] === "string" && HEX_64.test(tag[1])) {
      return tag[1].toLowerCase();
    }
    if (tag[0] === "description" && typeof tag[1] === "string" && tag[1].length < 16_000) {
      desc = tag[1];
    }
  }
  if (desc) {
    try {
      const parsed = JSON.parse(desc) as { pubkey?: unknown };
      if (typeof parsed.pubkey === "string" && HEX_64.test(parsed.pubkey)) {
        return parsed.pubkey.toLowerCase();
      }
    } catch {
      // ignore malformed zap description
    }
  }
  return null;
}

/**
 * Extract the human actor pubkey for an engagement event (for kind 9735 zap receipts,
 * uses the zap sender pubkey rather than the LNURL provider pubkey).
 */
export function extractEngagementActorPubkey(
  ev: Pick<EngagementNostrEvent, "kind" | "pubkey" | "tags">
): string | null {
  if (ev.kind === 9735) {
    return extractZapSenderPubkey(ev);
  }
  const author = ev.pubkey?.trim().toLowerCase();
  return author && HEX_64.test(author) ? author : null;
}

/**
 * Summarize raw Nostr interaction events (kinds 1, 6, 7, 16, 1111, 9735) into per-note
 * engagement counts & reply lists, matching iris-social's deduplication rules.
 * When `isAuthorAllowed` is provided, excludes events from actors outside the allowed set
 * (always keeping the signed-in `viewerPubkey` so local actions remain visible).
 */
export function summarizeNoteEngagements(
  targetNoteIds: readonly string[],
  events: readonly EngagementNostrEvent[],
  viewerPubkey?: string | null,
  isAuthorAllowed?: ((pubKey: string) => boolean) | null
): Map<string, NoteEngagementSummary> {
  const wanted = new Set(
    targetNoteIds.map((id) => id.trim().toLowerCase()).filter((id) => HEX_64.test(id))
  );
  const viewer = viewerPubkey?.trim().toLowerCase() || null;

  type Acc = {
    repliesById: Map<string, EngagementNostrEvent>;
    reactionsByAuthor: Map<string, EngagementNostrEvent>;
    repostAuthors: Set<string>;
    zapsByKey: Map<string, { sats: number; sender: string | null }>;
  };

  const accByNote = new Map<string, Acc>();
  for (const id of wanted) {
    accByNote.set(id, {
      repliesById: new Map(),
      reactionsByAuthor: new Map(),
      repostAuthors: new Set(),
      zapsByKey: new Map(),
    });
  }

  const allowsActor = (actor: string | null): boolean => {
    if (!isAuthorAllowed) return true;
    if (!actor) return false;
    if (viewer && actor === viewer) return true;
    return isAuthorAllowed(actor);
  };

  for (const ev of events) {
    const eid = ev.id?.toLowerCase();
    const author = ev.pubkey?.toLowerCase();
    if (!eid || !author) continue;

    if (ev.kind === 1 || ev.kind === 1111) {
      if (!allowsActor(author)) continue;
      const parentId = getDirectReplyTargetId(ev.tags);
      if (!parentId) continue;
      const acc = accByNote.get(parentId);
      if (acc && !acc.repliesById.has(eid)) {
        acc.repliesById.set(eid, ev);
      }
    } else if (ev.kind === 7) {
      if (!allowsActor(author)) continue;
      if (ev.content.trim() === "-") continue;
      const targetId = extractReferencedEventId(ev.tags);
      if (!targetId) continue;
      const acc = accByNote.get(targetId);
      if (!acc) continue;
      const prev = acc.reactionsByAuthor.get(author);
      if (
        !prev ||
        ev.created_at > prev.created_at ||
        (ev.created_at === prev.created_at && eid.localeCompare(prev.id.toLowerCase()) < 0)
      ) {
        acc.reactionsByAuthor.set(author, ev);
      }
    } else if (ev.kind === 6 || ev.kind === 16) {
      if (!allowsActor(author)) continue;
      const targetId = extractReferencedEventId(ev.tags);
      if (!targetId) continue;
      const acc = accByNote.get(targetId);
      if (acc) acc.repostAuthors.add(author);
    } else if (ev.kind === 9735) {
      const sender = extractZapSenderPubkey(ev);
      if (!allowsActor(sender)) continue;
      const targetId = extractReferencedEventId(ev.tags);
      if (!targetId) continue;
      const acc = accByNote.get(targetId);
      if (!acc) continue;
      const bolt11 = ev.tags.find((t) => t[0] === "bolt11" && typeof t[1] === "string")?.[1] ?? "";
      const sats = bolt11 ? parseBolt11Sats(bolt11) : 0;
      const key = bolt11 ? bolt11.toLowerCase() : eid;
      if (!acc.zapsByKey.has(key)) {
        acc.zapsByKey.set(key, { sats, sender });
      }
    }
  }

  const out = new Map<string, NoteEngagementSummary>();
  for (const [noteId, acc] of accByNote) {
    const replyEvents = Array.from(acc.repliesById.values()).sort((a, b) =>
      b.created_at !== a.created_at ? b.created_at - a.created_at : a.id.localeCompare(b.id)
    );
    const reactionAuthors = Array.from(acc.reactionsByAuthor.keys());
    const repostAuthors = Array.from(acc.repostAuthors);
    const viewerReaction = viewer ? acc.reactionsByAuthor.get(viewer) : undefined;
    const viewerDisplay = viewerReaction
      ? extractReactionDisplay(viewerReaction.content, viewerReaction.tags)
      : null;
    const viewerReactionContent =
      viewerDisplay?.kind === "text"
        ? viewerDisplay.text
        : viewerDisplay?.kind === "custom-emoji"
          ? `:${viewerDisplay.shortcode}:`
          : undefined;
    const viewerReactionShortcode =
      viewerDisplay?.kind === "custom-emoji" ? viewerDisplay.shortcode : undefined;
    const viewerReactionEmojiUrl =
      viewerDisplay?.kind === "custom-emoji" ? viewerDisplay.url : undefined;

    let zapSats = 0;
    let viewerZapped = false;
    const zapReceiptIds: string[] = [];
    for (const [key, z] of acc.zapsByKey) {
      zapReceiptIds.push(key);
      zapSats += z.sats;
      if (viewer && z.sender === viewer) viewerZapped = true;
    }

    out.set(noteId, {
      replyCount: replyEvents.length,
      repostCount: repostAuthors.length,
      reactionCount: reactionAuthors.length,
      zapCount: zapReceiptIds.length,
      zapSats,
      viewerReacted: Boolean(viewerReaction),
      ...(viewerReactionContent ? { viewerReactionContent } : {}),
      ...(viewerReactionShortcode ? { viewerReactionShortcode } : {}),
      ...(viewerReactionEmojiUrl ? { viewerReactionEmojiUrl } : {}),
      viewerReposted: Boolean(viewer && acc.repostAuthors.has(viewer)),
      viewerZapped,
      replyEvents,
      reactionAuthors,
      repostAuthors,
      zapReceiptIds,
    });
  }

  return out;
}

export function mergeNoteEngagement(
  base: NoteEngagementSummary | undefined,
  incoming: NoteEngagementSummary
): NoteEngagementSummary {
  if (!base) return incoming;
  const replyById = new Map<string, EngagementNostrEvent>();
  for (const ev of base.replyEvents) replyById.set(ev.id.toLowerCase(), ev);
  for (const ev of incoming.replyEvents) replyById.set(ev.id.toLowerCase(), ev);
  const replyEvents = Array.from(replyById.values()).sort((a, b) =>
    b.created_at !== a.created_at ? b.created_at - a.created_at : a.id.localeCompare(b.id)
  );
  const reactionAuthors = Array.from(
    new Set([...base.reactionAuthors, ...incoming.reactionAuthors])
  );
  const repostAuthors = Array.from(new Set([...base.repostAuthors, ...incoming.repostAuthors]));
  const zapReceiptIds = Array.from(new Set([...base.zapReceiptIds, ...incoming.zapReceiptIds]));
  const viewerReactionContent = incoming.viewerReactionContent ?? base.viewerReactionContent;
  const viewerReactionShortcode = incoming.viewerReactionContent
    ? incoming.viewerReactionShortcode
    : base.viewerReactionShortcode;
  const viewerReactionEmojiUrl = incoming.viewerReactionContent
    ? incoming.viewerReactionEmojiUrl
    : base.viewerReactionEmojiUrl;

  return {
    replyCount: Math.max(replyEvents.length, base.replyCount, incoming.replyCount),
    repostCount: Math.max(repostAuthors.length, base.repostCount, incoming.repostCount),
    reactionCount: Math.max(reactionAuthors.length, base.reactionCount, incoming.reactionCount),
    zapCount: Math.max(zapReceiptIds.length, base.zapCount, incoming.zapCount),
    zapSats: Math.max(base.zapSats, incoming.zapSats),
    viewerReacted: base.viewerReacted || incoming.viewerReacted,
    ...(viewerReactionContent ? { viewerReactionContent } : {}),
    ...(viewerReactionShortcode ? { viewerReactionShortcode } : {}),
    ...(viewerReactionEmojiUrl ? { viewerReactionEmojiUrl } : {}),
    viewerReposted: base.viewerReposted || incoming.viewerReposted,
    viewerZapped: base.viewerZapped || incoming.viewerZapped,
    replyEvents,
    reactionAuthors,
    repostAuthors,
    zapReceiptIds,
  };
}

export interface UnsignedNoteDraft {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}

export function buildReactionEventDraft(
  target: { id: string; pubkey: string; kind: number },
  content = "+",
  createdAt = Math.floor(Date.now() / 1000),
  emojiTag?: string[]
): UnsignedNoteDraft {
  const tags: string[][] = [
    ["e", target.id.toLowerCase()],
    ["p", target.pubkey.toLowerCase()],
    ["k", String(target.kind)],
  ];
  if (emojiTag && emojiTag[0] === "emoji" && emojiTag[1] && emojiTag[2]) {
    tags.push([...emojiTag]);
  }
  return {
    kind: 7,
    created_at: createdAt,
    tags,
    content: content.trim() || "+",
  };
}

export function buildRepostEventDraft(
  target: EngagementNostrEvent,
  createdAt = Math.floor(Date.now() / 1000)
): UnsignedNoteDraft {
  const isTextNote = target.kind === 1;
  const tags: string[][] = [
    ["e", target.id.toLowerCase()],
    ["p", target.pubkey.toLowerCase()],
  ];
  if (!isTextNote) {
    tags.push(["k", String(target.kind)]);
  }
  return {
    kind: isTextNote ? 6 : 16,
    created_at: createdAt,
    tags,
    content: JSON.stringify(target),
  };
}

export function buildReplyEventDraft(
  target: { id: string; pubkey: string; tags?: readonly string[][] },
  content: string,
  viewerPubkey?: string | null,
  createdAt = Math.floor(Date.now() / 1000)
): UnsignedNoteDraft {
  const targetId = target.id.toLowerCase();
  const targetAuthor = target.pubkey.toLowerCase();
  const viewer = viewerPubkey?.trim().toLowerCase() || null;
  const rootId = getThreadRootEventId(target.tags);

  const tags: string[][] = [];
  if (rootId && rootId !== targetId) {
    tags.push(["e", rootId, "", "root"]);
    tags.push(["e", targetId, "", "reply"]);
  } else {
    tags.push(["e", targetId, "", "root"]);
  }

  const pSet = new Set<string>([targetAuthor]);
  if (Array.isArray(target.tags)) {
    for (const tag of target.tags) {
      if (tag[0] === "p" && typeof tag[1] === "string" && HEX_64.test(tag[1])) {
        const pk = tag[1].toLowerCase();
        if (pk !== viewer) pSet.add(pk);
      }
    }
  }
  for (const pk of pSet) {
    tags.push(["p", pk]);
  }

  const trimmedContent = content.trim();
  return {
    kind: 1,
    created_at: createdAt,
    tags: buildContentReferenceTags(trimmedContent, tags),
    content: trimmedContent,
  };
}

export const PROFILE_INTERACTION_KINDS = [1, 6, 7, 16, 20, 1111, 30023] as const;
const PROFILE_INTERACTION_KIND_SET = new Set<number>(PROFILE_INTERACTION_KINDS);

/**
 * Matches bidirectional interactions between `profilePubKey` and `viewerPubKey`
 * (matching iris-social's "You" profile tab).
 */
export function isProfileInteractionEvent(
  event: { kind: number; pubkey: string; tags?: readonly string[][] },
  profilePubKey: string,
  viewerPubKey: string
): boolean {
  const profile = profilePubKey.trim().toLowerCase();
  const viewer = viewerPubKey.trim().toLowerCase();
  if (!profile || !viewer || profile === viewer) return false;
  if (!PROFILE_INTERACTION_KIND_SET.has(event.kind)) return false;
  const author = event.pubkey?.trim().toLowerCase();
  if (!Array.isArray(event.tags)) return false;
  const targetPk = author === profile ? viewer : author === viewer ? profile : null;
  if (!targetPk) return false;
  for (const tag of event.tags) {
    if (tag[0] === "p" && typeof tag[1] === "string" && tag[1].toLowerCase() === targetPk) {
      return true;
    }
  }
  return false;
}
