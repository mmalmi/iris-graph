import type { NostrEvent } from "nostr-pubsub";
import type { NoteEngagementSummary } from "./noteParser";
import type { PostAuthorMeta } from "./noteEngagementCache";

export interface ForYouRankOptions {
  nowSec?: number;
  follows?: ReadonlySet<string>;
  getEngagement?: (noteId: string) => NoteEngagementSummary | undefined;
  getAuthorMeta?: (pubKey: string) => PostAuthorMeta | undefined;
  personal?: ReadonlyMap<string, number>;
  seen?: ReadonlySet<string>;
}

const HOUR = 3600;
const URL_RE = /https?:\/\/\S+/gi;
const NOSTR_RE = /\b(?:nostr:)?(?:npub|nsec|note|nprofile|nevent|naddr|nhash)1[0-9a-z]+\b/gi;
const INLINE_TAG_RE = /#([\p{L}\p{N}_-]{2,32})/gu;
const NON_WORD_RE = /[^\p{L}\p{N}]+/gu;
const PURE_NUM_RE = /^\d+$/;

const KEYWORD_STOPWORDS = new Set(
  "the and for are but not you all can had her was one our out day get has him his how its may new now old see two way who did let put say she too use this that with from have your about just more what when where which their there they them then than been were will would could should into onto over under some such only very also here even most much many make made like time know take year good come back after first well work want give look think really still being going doing these those because through before while without other every always never today tonight post posts thread threads comment comments reply replies link http https www com org net nostr".split(
    " "
  )
);

const fingerprintCache = new WeakMap<NostrEvent, string>();
const hashtagCache = new WeakMap<NostrEvent, readonly string[]>();
const keywordCache = new WeakMap<NostrEvent, readonly string[]>();

export function postContentFingerprint(ev: NostrEvent): string {
  let cached = fingerprintCache.get(ev);
  if (cached !== undefined) return cached;
  cached = (ev.content || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(URL_RE, " ")
    .replace(NOSTR_RE, " ")
    .replace(INLINE_TAG_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 320);
  fingerprintCache.set(ev, cached);
  return cached;
}

export function extractForYouHashtags(ev: NostrEvent): readonly string[] {
  let cached = hashtagCache.get(ev);
  if (cached) return cached;
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const clean = raw.trim().replace(/^#+/, "").toLowerCase();
    if (clean.length < 2 || clean.length > 32 || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  for (let i = 0; i < ev.tags.length && out.length < 6; i++) {
    const t = ev.tags[i];
    if (t && t[0] === "t" && typeof t[1] === "string") add(t[1]);
  }
  if (out.length < 6 && ev.content) {
    INLINE_TAG_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = INLINE_TAG_RE.exec(ev.content)) !== null && out.length < 6) {
      add(m[1]!);
    }
  }
  hashtagCache.set(ev, out);
  return out;
}

export function extractForYouKeywords(ev: NostrEvent): readonly string[] {
  let cached = keywordCache.get(ev);
  if (cached) return cached;
  const cleaned = (ev.content || "")
    .slice(0, 480)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(URL_RE, " ")
    .replace(NOSTR_RE, " ")
    .replace(NON_WORD_RE, " ")
    .trim();
  const out: string[] = [];
  if (cleaned) {
    const seen = new Set<string>();
    const parts = cleaned.split(" ");
    for (let i = 0; i < parts.length && out.length < 8; i++) {
      const w = parts[i]!;
      if (w.length < 3 || w.length > 24 || seen.has(w)) continue;
      if (PURE_NUM_RE.test(w) || KEYWORD_STOPWORDS.has(w)) continue;
      seen.add(w);
      out.push(w);
    }
  }
  keywordCache.set(ev, out);
  return out;
}

function computeEngagementWeight(
  ev: NostrEvent,
  eng: NoteEngagementSummary | undefined,
  follows: ReadonlySet<string> | undefined,
  getAuthorMeta: ((pubKey: string) => PostAuthorMeta | undefined) | undefined
): number {
  if (!eng) return 0;
  const authorPk = ev.pubkey.toLowerCase();
  const actorWeights = new Map<string, number>();

  const actorTrust = (actor: string): number => {
    if (follows?.has(actor)) return 1.4;
    const meta = getAuthorMeta?.(actor);
    if (meta?.distance === 1) return 1.4;
    if (meta?.distance === 2) {
      return 0.08 + 0.72 * Math.min(1, Math.max(0, meta.mutualCount ?? 0) / 20);
    }
    if (meta?.distance === 3) return 0.12;
    return 0.25;
  };

  const bump = (rawActor: string, scale: number) => {
    const actor = rawActor.toLowerCase();
    if (!actor || actor === authorPk) return;
    const w = scale * actorTrust(actor);
    const prev = actorWeights.get(actor) ?? 0;
    if (w > prev) actorWeights.set(actor, w);
  };

  for (let i = 0; i < eng.reactionAuthors.length; i++) bump(eng.reactionAuthors[i]!, 1.0);
  for (let i = 0; i < eng.repostAuthors.length; i++) bump(eng.repostAuthors[i]!, 1.25);
  for (let i = 0; i < eng.replyEvents.length; i++) bump(eng.replyEvents[i]!.pubkey, 0.55);

  let total = 0;
  for (const w of actorWeights.values()) total += w;

  // Include counts beyond listed authors (e.g. zaps and aggregated replies not yet expanded)
  const uncountedReactions = Math.max(0, eng.reactionCount - eng.reactionAuthors.length);
  const uncountedReposts = Math.max(0, eng.repostCount - eng.repostAuthors.length);
  const uncountedReplies = Math.max(0, eng.replyCount - eng.replyEvents.length);
  total +=
    uncountedReactions * 0.3 +
    uncountedReposts * 0.4 +
    uncountedReplies * 0.2 +
    eng.zapCount * 1.15;

  return total;
}

/**
 * Rank community / bridge / topic posts for the `For You` tab:
 * combines social-graph proximity, weighted engagement, power-law freshness decay,
 * local Bayesian Ridge personal lift, author/duplicate diversity damping, and
 * fresh exploration slots so no single hyper-poster floods the feed.
 */
export function rankForYouPosts(
  events: readonly NostrEvent[],
  options: ForYouRankOptions = {}
): NostrEvent[] {
  if (events.length <= 1) return [...events];
  const nowSec = options.nowSec ?? Date.now() / 1000;
  const follows = options.follows;

  const scored = events.map((ev) => {
    const id = ev.id.toLowerCase();
    const authorPk = ev.pubkey.toLowerCase();
    const ageHours = Math.max(0, nowSec - ev.created_at) / HOUR;
    const eng = options.getEngagement?.(id);
    const engagement = computeEngagementWeight(ev, eng, follows, options.getAuthorMeta);
    const meta = options.getAuthorMeta?.(authorPk);
    const dist = meta?.distance;
    const social =
      follows?.has(authorPk) || dist === 1
        ? 0.65
        : dist === 2
          ? 0.22 + 0.2 * Math.min(1, Math.max(0, meta?.mutualCount ?? 0) / 20)
          : 0;
    const rawPersonal = options.personal?.get(id);
    const personal =
      typeof rawPersonal === "number" && Number.isFinite(rawPersonal)
        ? Math.min(1, Math.max(0, rawPersonal))
        : 0;
    const freshness = 1 / Math.pow(1 + Math.min(ageHours, 24 * 90) / 36, 1.35);
    const seenMult = options.seen?.has(id) ? 0.65 : 1;
    const score =
      (1 + 2.8 * Math.log1p(engagement) + social) *
      (1 + 2.2 * personal) *
      freshness *
      seenMult;
    return { ev, id, authorPk, score, engagement, ageHours };
  });

  scored.sort(
    (a, b) => b.score - a.score || b.ev.created_at - a.ev.created_at || a.id.localeCompare(b.id)
  );

  const fps = scored.map((r) => postContentFingerprint(r.ev));
  const used = new Uint8Array(scored.length);
  const authorCounts = new Map<string, number>();
  const seenFps = new Set<string>();
  const out: NostrEvent[] = [];
  const frontier = Math.min(120, scored.length);

  while (out.length < frontier) {
    let best = -1;
    let bestVal = -Infinity;
    let explore = false;
    if (out.length % 5 === 4) {
      for (let i = 0; i < scored.length; i++) {
        if (used[i]) continue;
        const r = scored[i]!;
        if (
          r.ageHours < 24 &&
          r.engagement === 0 &&
          !authorCounts.has(r.authorPk) &&
          !options.seen?.has(r.id)
        ) {
          explore = true;
          break;
        }
      }
    }
    for (let i = 0; i < scored.length; i++) {
      if (used[i]) continue;
      const r = scored[i]!;
      if (
        explore &&
        (r.ageHours >= 24 || r.engagement > 0 || authorCounts.has(r.authorPk) || options.seen?.has(r.id))
      ) {
        continue;
      }
      const fp = fps[i]!;
      const authorCount = authorCounts.get(r.authorPk) ?? 0;
      const val =
        r.score *
        Math.pow(0.32, Math.min(8, authorCount)) *
        (fp.length > 30 && seenFps.has(fp) ? 0.08 : 1);
      if (val > bestVal) {
        bestVal = val;
        best = i;
      }
    }
    if (best < 0) break;
    used[best] = 1;
    const chosen = scored[best]!;
    out.push(chosen.ev);
    authorCounts.set(chosen.authorPk, (authorCounts.get(chosen.authorPk) ?? 0) + 1);
    if (fps[best]!.length > 30) seenFps.add(fps[best]!);
  }

  for (let i = 0; i < scored.length; i++) {
    if (!used[i]) out.push(scored[i]!.ev);
  }
  return out;
}
