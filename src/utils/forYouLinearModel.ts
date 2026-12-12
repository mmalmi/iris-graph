/**
 * Resource-optimized Non-Negative Bayesian Ridge personalization model for `For You` feeds.
 *
 * Pure TypeScript with zero DOM or Svelte dependencies. Uses flat Float64Array
 * normal equations, WeakMap-cached hashtag/keyword extraction, leave-one-post-out
 * causal training, and bounded localStorage persistence (~1–3 ms fit/rank).
 */
import type { NostrEvent } from "nostr-pubsub";
import type { NoteEngagementSummary } from "./noteParser";
import { extractForYouHashtags, extractForYouKeywords } from "./forYouRanker";

export type ForYouSignalKind = "zap" | "reply" | "repost" | "like" | "open";
export type ForYouLinearStage = "insufficient-data" | "prior" | "personalized";

export const FOR_YOU_LINEAR_VERSION = 1;
export const FOR_YOU_FEATURE_COUNT = 8;
export const MIN_DWELL_MS = 4_000;
export const MAX_DWELL_MS = 45_000;
export const MIN_ENGAGED_FOR_PRIOR = 2;
export const MIN_TRAIN_POSITIVES = 8;
export const MIN_TRAIN_NEGATIVES = 10;

const STORAGE_KEY = "iris.graph.forYouLinear.v1";
const MAX_STORED_AUTHORS = 96;
const MAX_STORED_TAGS = 48;
const MAX_STORED_KEYWORDS = 96;
const MAX_STORED_CO_ENGAGERS = 32;
const MAX_LOCAL_SIGNALS = 128;
const DEFAULT_LAMBDA = 20;
const COORDINATE_DESCENT_SWEEPS = 55;
const HALF_LIFE_DAYS = 60;

export const SIGNAL_WEIGHTS: Readonly<Record<ForYouSignalKind, number>> = Object.freeze({
  zap: 4.0,
  reply: 3.0,
  repost: 2.4,
  like: 1.0,
  open: 0.65,
});

export const SIGNAL_TARGETS: Readonly<Record<ForYouSignalKind, number>> = Object.freeze({
  zap: 1.0,
  reply: 0.82,
  repost: 0.72,
  like: 0.45,
  open: 0.30,
});

/**
 * Calibrated non-negative prior over the 8 Nostr features:
 * [authorStrong, authorLike, authorRead, authorEngRate,
 *  hashtagAff, keywordAff, coEngagerPost, followEndorse]
 */
export const FOR_YOU_PRIOR = Object.freeze({
  intercept: 0.28,
  weights: Object.freeze([
    0.055, // authorStrong (zap / reply / repost)
    0.022, // authorLike
    0.018, // authorRead (thread open + dwell)
    0.068, // authorEngRate
    0.072, // hashtagAff
    0.048, // keywordAff
    0.078, // coEngagerPost
    0.045, // followEndorse
  ] as readonly number[]),
  means: Object.freeze([0.12, 0.22, 0.25, 0.20, 0.30, 0.24, 0.20, 0.45] as readonly number[]),
  stds: Object.freeze([0.32, 0.44, 0.46, 0.34, 0.48, 0.40, 0.38, 0.75] as readonly number[]),
});

export interface LocalForYouSignal {
  targetId: string;
  author: string;
  kind: ForYouSignalKind;
  at: number;
  dwellMs?: number;
  tags?: readonly string[];
  keywords?: readonly string[];
}

export interface AuthorAffinity {
  /** Weighted strong intents (zap / reply / repost). */
  s: number;
  /** Weighted likes. */
  l: number;
  /** Weighted thread reads (open + dwell). */
  r: number;
  /** Total recency-decayed engagement weight. */
  w: number;
  /** Distinct seen posts by this author. */
  n: number;
}

export interface ForYouLinearModelState {
  v: number;
  viewer: string;
  stage: ForYouLinearStage;
  updatedAt: number;
  intercept: number;
  weights: number[];
  means: number[];
  stds: number[];
  authors: Record<string, AuthorAffinity>;
  tags: Record<string, number>;
  keywords: Record<string, number>;
  coEngagers: Record<string, number>;
  engaged: number;
}

export interface LinearExample {
  features: Float64Array;
  target: number;
  sampleWeight: number;
}

export interface ForYouLinearRuntime {
  record: (viewer: string, event: NostrEvent, kind: ForYouSignalKind, dwellMs?: number) => boolean;
  sync: (input: {
    viewer: string;
    events: readonly NostrEvent[];
    getEngagement: (noteId: string) => NoteEngagementSummary | undefined;
    follows: ReadonlySet<string>;
    onUpdate: () => void;
  }) => void;
  score: (
    viewer: string,
    events: readonly NostrEvent[],
    getEngagement: (noteId: string) => NoteEngagementSummary | undefined,
    follows: ReadonlySet<string>
  ) => ReadonlyMap<string, number>;
  reset: (viewer: string) => void;
  cancel: () => void;
}

interface StoredViewerData {
  signals: LocalForYouSignal[];
  model?: ForYouLinearModelState;
}

type StoredRoot = Record<string, StoredViewerData>;

const HEX_64_RE = /^[0-9a-f]{64}$/;

export function dwellMultiplier(dwellMs: number | undefined): number {
  if (!dwellMs || !Number.isFinite(dwellMs) || dwellMs < MIN_DWELL_MS) return 1;
  const clamped = Math.min(MAX_DWELL_MS, dwellMs);
  const ratio =
    Math.log1p((clamped - MIN_DWELL_MS) / 5_000) /
    Math.log1p((MAX_DWELL_MS - MIN_DWELL_MS) / 5_000);
  return 1 + 0.75 * Math.max(0, Math.min(1, ratio));
}

export function signalWeight(kind: ForYouSignalKind, dwellMs?: number): number {
  return kind === "open" ? SIGNAL_WEIGHTS.open * dwellMultiplier(dwellMs) : SIGNAL_WEIGHTS[kind];
}

export function signalTarget(kind: ForYouSignalKind, dwellMs?: number): number {
  if (kind !== "open") return SIGNAL_TARGETS[kind];
  const bonus = Math.max(0, Math.min(1, (dwellMultiplier(dwellMs) - 1) / 0.75));
  return SIGNAL_TARGETS.open + 0.12 * bonus;
}

export function recencyDecay(atSec: number, nowSec: number, halfLifeDays = HALF_LIFE_DAYS): number {
  const ageDays = Math.max(0, (nowSec - atSec) / 86_400);
  return Math.pow(0.5, ageDays / halfLifeDays);
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function topEntries<T>(entries: Array<[string, T]>, scoreOf: (v: T) => number, limit: number): Record<string, T> {
  entries.sort((a, b) => scoreOf(b[1]) - scoreOf(a[1]));
  const out: Record<string, T> = {};
  const n = Math.min(limit, entries.length);
  for (let i = 0; i < n; i++) out[entries[i]![0]] = entries[i]![1];
  return out;
}

/**
 * Exact Non-Negative Bayesian Ridge Regression via cyclic coordinate descent on
 * a flat Float64Array (d+1)x(d+1) normal equations matrix (zero nested arrays).
 */
export function fitNonNegativeBayesianRidge(
  examples: readonly LinearExample[],
  options: { lambda?: number; priorWeights?: readonly number[] } = {}
): { intercept: number; weights: number[]; means: number[]; stds: number[] } {
  const d = FOR_YOU_FEATURE_COUNT;
  const n = examples.length;
  const lambda = options.lambda ?? DEFAULT_LAMBDA;
  const prior = options.priorWeights ?? FOR_YOU_PRIOR.weights;

  const means = new Float64Array(d);
  const stds = new Float64Array(d);
  stds.fill(1);
  if (n === 0) {
    return {
      intercept: FOR_YOU_PRIOR.intercept,
      weights: [...prior],
      means: [...FOR_YOU_PRIOR.means],
      stds: [...FOR_YOU_PRIOR.stds],
    };
  }

  let wSum = 0;
  for (let i = 0; i < n; i++) {
    const ex = examples[i]!;
    const sw = ex.sampleWeight;
    wSum += sw;
    for (let j = 0; j < d; j++) means[j] += sw * ex.features[j]!;
  }
  const invW = wSum > 1e-9 ? 1 / wSum : 1;
  for (let j = 0; j < d; j++) means[j] *= invW;

  for (let i = 0; i < n; i++) {
    const ex = examples[i]!;
    const sw = ex.sampleWeight;
    for (let j = 0; j < d; j++) {
      const diff = ex.features[j]! - means[j]!;
      stds[j] += sw * diff * diff;
    }
  }
  for (let j = 0; j < d; j++) {
    const v = Math.sqrt(Math.max(0, (stds[j]! - 1) * invW));
    stds[j] = v > 1e-4 ? v : 1;
  }

  const p = d + 1;
  const xtx = new Float64Array(p * p);
  const xty = new Float64Array(p);
  const row = new Float64Array(p);
  row[0] = 1;

  for (let i = 0; i < n; i++) {
    const ex = examples[i]!;
    const sw = ex.sampleWeight;
    const y = ex.target;
    for (let j = 0; j < d; j++) {
      row[j + 1] = (ex.features[j]! - means[j]!) / stds[j]!;
    }
    for (let a = 0; a < p; a++) {
      const swRa = sw * row[a]!;
      xty[a] += swRa * y;
      const base = a * p;
      for (let b = a; b < p; b++) {
        xtx[base + b] += swRa * row[b]!;
      }
    }
  }
  for (let a = 0; a < p; a++) {
    for (let b = 0; b < a; b++) xtx[a * p + b] = xtx[b * p + a]!;
  }

  // Bayesian ridge diagonal prior around calibrated non-negative prior weights
  const theta = new Float64Array(p);
  theta[0] = FOR_YOU_PRIOR.intercept;
  for (let j = 0; j < d; j++) {
    theta[j + 1] = prior[j]!;
    xtx[(j + 1) * p + (j + 1)] += lambda;
    xty[j + 1] += lambda * prior[j]!;
  }
  xtx[0] += 0.5;
  xty[0] += 0.5 * FOR_YOU_PRIOR.intercept;

  for (let sweep = 0; sweep < COORDINATE_DESCENT_SWEEPS; sweep++) {
    for (let a = 0; a < p; a++) {
      const diag = xtx[a * p + a]!;
      if (diag <= 1e-12) continue;
      let rhs = xty[a]!;
      const base = a * p;
      for (let b = 0; b < p; b++) {
        if (b !== a) rhs -= xtx[base + b]! * theta[b]!;
      }
      const next = rhs / diag;
      theta[a] = a === 0 ? Math.max(0.05, Math.min(0.85, next)) : Math.max(0, next);
    }
  }

  return {
    intercept: round3(theta[0]!),
    weights: Array.from(theta.subarray(1), (v) => round3(v)),
    means: Array.from(means, (v) => round3(v)),
    stds: Array.from(stds, (v) => round3(v)),
  };
}

function buildFeatureVector(
  ev: NostrEvent,
  model: {
    viewer: string;
    authors: Record<string, AuthorAffinity>;
    tags: Record<string, number>;
    keywords: Record<string, number>;
    coEngagers: Record<string, number>;
  },
  eng: NoteEngagementSummary | undefined,
  follows: ReadonlySet<string>,
  out: Float64Array,
  lopoDelta?: { s: number; l: number; r: number; w: number; tags?: readonly string[]; keywords?: readonly string[] }
): void {
  const author = ev.pubkey.toLowerCase();
  const aff = model.authors[author];
  const s = Math.max(0, (aff?.s ?? 0) - (lopoDelta?.s ?? 0));
  const l = Math.max(0, (aff?.l ?? 0) - (lopoDelta?.l ?? 0));
  const r = Math.max(0, (aff?.r ?? 0) - (lopoDelta?.r ?? 0));
  const w = Math.max(0, (aff?.w ?? 0) - (lopoDelta?.w ?? 0));
  const seenN = Math.max(0, (aff?.n ?? 0) - (lopoDelta ? 1 : 0));
  const engRate = w / (seenN + 4);

  const postTags = extractForYouHashtags(ev);
  let tagSum = 0;
  for (let i = 0; i < postTags.length; i++) {
    let v = model.tags[postTags[i]!] ?? 0;
    if (lopoDelta?.tags?.includes(postTags[i]!)) v = Math.max(0, v - lopoDelta.w);
    tagSum += v;
  }

  const postKws = extractForYouKeywords(ev);
  let kwSum = 0;
  for (let i = 0; i < postKws.length; i++) {
    let v = model.keywords[postKws[i]!] ?? 0;
    if (lopoDelta?.keywords?.includes(postKws[i]!)) v = Math.max(0, v - lopoDelta.w);
    kwSum += v;
  }

  let coScore = 0;
  let followScore = 0;
  if (eng) {
    const seenPeers = new Set<string>();
    const visitPeer = (raw: string, mult: number) => {
      const pk = raw.toLowerCase();
      if (!pk || pk === author || pk === model.viewer || seenPeers.has(pk)) return;
      seenPeers.add(pk);
      const sim = model.coEngagers[pk] ?? 0;
      if (sim > 0) coScore += sim * mult;
      if (follows.has(pk)) followScore += mult;
    };
    for (let i = 0; i < eng.repostAuthors.length; i++) visitPeer(eng.repostAuthors[i]!, 1.3);
    for (let i = 0; i < eng.reactionAuthors.length; i++) visitPeer(eng.reactionAuthors[i]!, 1.0);
    for (let i = 0; i < eng.replyEvents.length; i++) visitPeer(eng.replyEvents[i]!.pubkey, 0.7);
  }

  out[0] = Math.log1p(s);
  out[1] = Math.log1p(l);
  out[2] = Math.log1p(r);
  out[3] = Math.log1p(engRate);
  out[4] = Math.log1p(tagSum);
  out[5] = Math.log1p(kwSum * 0.5);
  out[6] = Math.log1p(coScore * 4);
  out[7] = Math.log1p(followScore);
}

export function trainForYouLinearModel(input: {
  viewer: string;
  localSignals: readonly LocalForYouSignal[];
  events: readonly NostrEvent[];
  getEngagement: (noteId: string) => NoteEngagementSummary | undefined;
  follows: ReadonlySet<string>;
  nowSec?: number;
  lambda?: number;
}): ForYouLinearModelState {
  const viewer = input.viewer;
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);

  // Merge local signals + observed viewer reactions/reposts in engagement cache per targetId
  interface PosAgg {
    targetId: string;
    author: string;
    s: number;
    l: number;
    r: number;
    w: number;
    target: number;
    tags: readonly string[];
    keywords: readonly string[];
  }
  const posByTarget = new Map<string, PosAgg>();
  const eventById = new Map<string, NostrEvent>();
  const seenAuthorPosts = new Map<string, number>();

  for (let i = 0; i < input.events.length; i++) {
    const ev = input.events[i]!;
    const id = ev.id.toLowerCase();
    const author = ev.pubkey.toLowerCase();
    eventById.set(id, ev);
    if (author !== viewer) {
      seenAuthorPosts.set(author, (seenAuthorPosts.get(author) ?? 0) + 1);
    }
    const eng = input.getEngagement(id);
    if (eng && author !== viewer) {
      const addNet = (kind: ForYouSignalKind) => {
        const w = signalWeight(kind) * recencyDecay(ev.created_at, nowSec);
        const tgt = signalTarget(kind);
        let cur = posByTarget.get(id);
        if (!cur) {
          cur = {
            targetId: id,
            author,
            s: 0,
            l: 0,
            r: 0,
            w: 0,
            target: 0,
            tags: extractForYouHashtags(ev),
            keywords: extractForYouKeywords(ev),
          };
          posByTarget.set(id, cur);
        }
        if (kind === "like") cur.l += w;
        else if (kind === "open") cur.r += w;
        else cur.s += w;
        cur.w += w;
        if (tgt > cur.target) cur.target = tgt;
      };
      if (eng.viewerZapped) addNet("zap");
      if (eng.viewerReposted) addNet("repost");
      if (eng.viewerReacted) addNet("like");
    }
  }

  for (let i = 0; i < input.localSignals.length; i++) {
    const sig = input.localSignals[i]!;
    const id = sig.targetId.toLowerCase();
    const author = sig.author.toLowerCase();
    if (!id || !author || author === viewer) continue;
    const dec = recencyDecay(sig.at, nowSec);
    const w = signalWeight(sig.kind, sig.dwellMs) * dec;
    const tgt = signalTarget(sig.kind, sig.dwellMs);
    const ev = eventById.get(id);
    let cur = posByTarget.get(id);
    if (!cur) {
      cur = {
        targetId: id,
        author,
        s: 0,
        l: 0,
        r: 0,
        w: 0,
        target: 0,
        tags: sig.tags ?? (ev ? extractForYouHashtags(ev) : []),
        keywords: sig.keywords ?? (ev ? extractForYouKeywords(ev) : []),
      };
      posByTarget.set(id, cur);
    }
    if (sig.kind === "like") cur.l += w;
    else if (sig.kind === "open") cur.r += w;
    else cur.s += w;
    cur.w += w;
    if (tgt > cur.target) cur.target = tgt;
  }

  const authorMap = new Map<string, AuthorAffinity>();
  const tagMap = new Map<string, number>();
  const kwMap = new Map<string, number>();
  const coEngagerMap = new Map<string, number>();

  for (const pos of posByTarget.values()) {
    let a = authorMap.get(pos.author);
    if (!a) {
      a = { s: 0, l: 0, r: 0, w: 0, n: seenAuthorPosts.get(pos.author) ?? 1 };
      authorMap.set(pos.author, a);
    }
    a.s += pos.s;
    a.l += pos.l;
    a.r += pos.r;
    a.w += pos.w;

    for (let i = 0; i < pos.tags.length; i++) {
      const t = pos.tags[i]!;
      tagMap.set(t, (tagMap.get(t) ?? 0) + pos.w);
    }
    for (let i = 0; i < pos.keywords.length; i++) {
      const kw = pos.keywords[i]!;
      kwMap.set(kw, (kwMap.get(kw) ?? 0) + pos.w);
    }

    const eng = input.getEngagement(pos.targetId);
    if (eng) {
      const addCo = (raw: string, mult: number) => {
        const pk = raw.toLowerCase();
        if (!pk || pk === viewer || pk === pos.author) return;
        coEngagerMap.set(pk, (coEngagerMap.get(pk) ?? 0) + pos.w * mult);
      };
      for (let i = 0; i < eng.repostAuthors.length; i++) addCo(eng.repostAuthors[i]!, 0.35);
      for (let i = 0; i < eng.reactionAuthors.length; i++) addCo(eng.reactionAuthors[i]!, 0.25);
    }
  }

  // Normalize co-engager weights into (0, 1]
  let maxCo = 0;
  for (const v of coEngagerMap.values()) if (v > maxCo) maxCo = v;
  if (maxCo > 0) {
    for (const [k, v] of coEngagerMap) coEngagerMap.set(k, round3(v / maxCo));
  }

  const authors = topEntries(Array.from(authorMap.entries()), (v) => v.w, MAX_STORED_AUTHORS);
  const tags = topEntries(Array.from(tagMap.entries()), (v) => v, MAX_STORED_TAGS);
  const keywords = topEntries(Array.from(kwMap.entries()), (v) => v, MAX_STORED_KEYWORDS);
  const coEngagers = topEntries(Array.from(coEngagerMap.entries()), (v) => v, MAX_STORED_CO_ENGAGERS);

  const engaged = posByTarget.size;
  if (engaged < MIN_ENGAGED_FOR_PRIOR) {
    return {
      v: FOR_YOU_LINEAR_VERSION,
      viewer,
      stage: "insufficient-data",
      updatedAt: nowSec,
      intercept: FOR_YOU_PRIOR.intercept,
      weights: [...FOR_YOU_PRIOR.weights],
      means: [...FOR_YOU_PRIOR.means],
      stds: [...FOR_YOU_PRIOR.stds],
      authors,
      tags,
      keywords,
      coEngagers,
      engaged,
    };
  }

  const baseProfile = { viewer, authors, tags, keywords, coEngagers };
  const examples: LinearExample[] = [];
  let positives = 0;
  let negatives = 0;

  for (const [id, ev] of eventById) {
    if (ev.pubkey.toLowerCase() === viewer) continue;
    const pos = posByTarget.get(id);
    const eng = input.getEngagement(id);
    const feat = new Float64Array(FOR_YOU_FEATURE_COUNT);
    if (pos) {
      buildFeatureVector(ev, baseProfile, eng, input.follows, feat, {
        s: pos.s,
        l: pos.l,
        r: pos.r,
        w: pos.w,
        tags: pos.tags,
        keywords: pos.keywords,
      });
      examples.push({ features: feat, target: pos.target, sampleWeight: 1.5 });
      positives++;
    } else if (negatives < 160) {
      buildFeatureVector(ev, baseProfile, eng, input.follows, feat);
      examples.push({ features: feat, target: 0, sampleWeight: 1.0 });
      negatives++;
    }
  }

  const canFit = positives >= MIN_TRAIN_POSITIVES && negatives >= MIN_TRAIN_NEGATIVES;
  const fitted = canFit
    ? fitNonNegativeBayesianRidge(examples, { lambda: input.lambda })
    : {
        intercept: FOR_YOU_PRIOR.intercept,
        weights: [...FOR_YOU_PRIOR.weights],
        means: [...FOR_YOU_PRIOR.means],
        stds: [...FOR_YOU_PRIOR.stds],
      };

  return {
    v: FOR_YOU_LINEAR_VERSION,
    viewer,
    stage: canFit ? "personalized" : "prior",
    updatedAt: nowSec,
    intercept: fitted.intercept,
    weights: fitted.weights,
    means: fitted.means,
    stds: fitted.stds,
    authors,
    tags,
    keywords,
    coEngagers,
    engaged,
  };
}

export function scoreForYouLinearBatch(
  model: ForYouLinearModelState,
  events: readonly NostrEvent[],
  getEngagement: (noteId: string) => NoteEngagementSummary | undefined,
  follows: ReadonlySet<string>
): Map<string, number> {
  const out = new Map<string, number>();
  if (model.stage === "insufficient-data" || events.length === 0) return out;
  const feat = new Float64Array(FOR_YOU_FEATURE_COUNT);
  const w = model.weights;
  const m = model.means;
  const s = model.stds;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    const id = ev.id.toLowerCase();
    buildFeatureVector(ev, model, getEngagement(id), follows, feat);
    let raw = model.intercept;
    for (let j = 0; j < FOR_YOU_FEATURE_COUNT; j++) {
      const std = s[j]! > 1e-6 ? s[j]! : 1;
      raw += (w[j] ?? 0) * ((feat[j]! - (m[j] ?? 0)) / std);
    }
    const lift = clamp01(raw);
    if (lift > 0.001) out.set(id, lift);
  }
  return out;
}

function readStore(): StoredRoot {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as StoredRoot) : {};
  } catch {
    return {};
  }
}

function writeStore(root: StoredRoot): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(root));
  } catch {
    // ignore quota / restricted storage
  }
}

export function createForYouLinearRuntime(): ForYouLinearRuntime {
  const store: StoredRoot = readStore();
  let idleHandle: number | null = null;
  let lastScoreKey = "";
  let lastScoreMap: Map<string, number> = new Map();

  const ensureViewer = (viewer: string): StoredViewerData => {
    let entry = store[viewer];
    if (!entry || !Array.isArray(entry.signals)) {
      entry = { signals: [] };
      store[viewer] = entry;
    }
    return entry;
  };

  const cancel = () => {
    if (idleHandle !== null) {
      if (typeof cancelIdleCallback === "function") cancelIdleCallback(idleHandle);
      else clearTimeout(idleHandle);
      idleHandle = null;
    }
  };

  return {
    record(viewer, event, kind, dwellMs) {
      const id = event.id?.toLowerCase();
      const author = event.pubkey?.toLowerCase();
      if (!id || !author || !HEX_64_RE.test(id) || !HEX_64_RE.test(author) || author === viewer) {
        return false;
      }
      const entry = ensureViewer(viewer);
      const nowSec = Math.floor(Date.now() / 1000);
      const existing = entry.signals.find((s) => s.targetId === id && s.kind === kind);
      if (existing) {
        if (kind === "open" && dwellMs && dwellMs > (existing.dwellMs ?? 0)) {
          existing.dwellMs = Math.min(MAX_DWELL_MS, Math.round(dwellMs));
          existing.at = nowSec;
        } else {
          return false;
        }
      } else {
        entry.signals.push({
          targetId: id,
          author,
          kind,
          at: nowSec,
          ...(dwellMs ? { dwellMs: Math.min(MAX_DWELL_MS, Math.round(dwellMs)) } : {}),
          tags: extractForYouHashtags(event),
          keywords: extractForYouKeywords(event),
        });
        if (entry.signals.length > MAX_LOCAL_SIGNALS) {
          entry.signals.splice(0, entry.signals.length - MAX_LOCAL_SIGNALS);
        }
      }
      // Immediately refresh lightweight prior state so the next render benefits
      entry.model = trainForYouLinearModel({
        viewer,
        localSignals: entry.signals,
        events: [],
        getEngagement: () => undefined,
        follows: new Set(),
        nowSec,
      });
      lastScoreKey = "";
      writeStore(store);
      return true;
    },

    sync({ viewer, events, getEngagement, follows, onUpdate }) {
      cancel();
      const entry = ensureViewer(viewer);
      const run = () => {
        idleHandle = null;
        const next = trainForYouLinearModel({
          viewer,
          localSignals: entry.signals,
          events,
          getEngagement,
          follows,
        });
        const prev = entry.model;
        const changed =
          !prev ||
          prev.stage !== next.stage ||
          prev.engaged !== next.engaged ||
          prev.intercept !== next.intercept ||
          prev.weights.some((val, idx) => Math.abs(val - (next.weights[idx] ?? 0)) > 0.005);
        entry.model = next;
        if (changed) {
          lastScoreKey = "";
          writeStore(store);
          onUpdate();
        }
      };
      if (typeof requestIdleCallback === "function") {
        idleHandle = requestIdleCallback(run, { timeout: 600 });
      } else {
        idleHandle = setTimeout(run, 120) as unknown as number;
      }
    },

    score(viewer, events, getEngagement, follows) {
      const model = store[viewer]?.model;
      if (!model || model.stage === "insufficient-data" || events.length === 0) {
        return new Map();
      }
      const key = `${viewer}:${model.updatedAt}:${model.engaged}:${events.length}:${events[0]!.id}:${events[events.length - 1]!.id}`;
      if (key === lastScoreKey) return lastScoreMap;
      lastScoreKey = key;
      lastScoreMap = scoreForYouLinearBatch(model, events, getEngagement, follows);
      return lastScoreMap;
    },

    reset(viewer) {
      delete store[viewer];
      lastScoreKey = "";
      lastScoreMap = new Map();
      writeStore(store);
    },

    cancel,
  };
}
