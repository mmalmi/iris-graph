import type { NostrEvent } from "nostr-pubsub";
import { describe, expect, it } from "vitest";
import {
  extractForYouHashtags,
  extractForYouKeywords,
  rankForYouPosts,
} from "../src/utils/forYouRanker";
import {
  fitNonNegativeBayesianRidge,
  FOR_YOU_FEATURE_COUNT,
  scoreForYouLinearBatch,
  trainForYouLinearModel,
  type LocalForYouSignal,
} from "../src/utils/forYouLinearModel";
import { EMPTY_NOTE_ENGAGEMENT, type NoteEngagementSummary } from "../src/utils/noteParser";

const pk = (n: number) => n.toString(16).padStart(64, "0");
const eid = (n: number) => `e${n.toString(16).padStart(63, "0")}`;

function makeEvent(
  idNum: number,
  authorNum: number,
  createdAt: number,
  content: string,
  tags: string[][] = []
): NostrEvent {
  return {
    id: eid(idNum),
    pubkey: pk(authorNum),
    kind: 1,
    created_at: createdAt,
    content,
    tags,
    sig: "0".repeat(128),
  };
}

describe("For You social ranker and Bayesian Ridge linear model", () => {
  it("damps prolific single-author flooding and surfaces engaging + fresh community posts", () => {
    const now = 1_750_000_000;
    const floodAuthor = 10;
    const events: NostrEvent[] = [
      // One noisy user posts 6 rapid-fire low-engagement updates
      ...Array.from({ length: 6 }, (_, i) =>
        makeEvent(100 + i, floodAuthor, now - i * 120, `Quick repetitive thought number ${i} about life`)
      ),
      // Engaged post from another community member 2h ago
      makeEvent(200, 20, now - 7200, "Deep dive into open Bitcoin cryptography #bitcoin", [
        ["t", "bitcoin"],
      ]),
      // Fresh post from a 1° followed friend 1h ago
      makeEvent(201, 21, now - 3600, "Shipping new Lightning channel tooling today #lightning", [
        ["t", "lightning"],
      ]),
    ];

    const engById = new Map<string, NoteEngagementSummary>([
      [
        eid(200),
        {
          ...EMPTY_NOTE_ENGAGEMENT,
          reactionCount: 6,
          reactionAuthors: [pk(30), pk(31), pk(32)],
          zapCount: 2,
          zapSats: 2100,
        },
      ],
    ]);

    const ranked = rankForYouPosts(events, {
      nowSec: now,
      follows: new Set([pk(21), pk(30)]),
      getEngagement: (id) => engById.get(id),
      getAuthorMeta: (author) => (author === pk(21) ? { distance: 1 } : { distance: 2, mutualCount: 5 }),
    });

    // Engaged post & followed friend outrank the noisy flood, and floodAuthor does not hog top 3 slots
    expect(ranked[0]!.id).toBe(eid(200));
    expect(ranked[1]!.id).toBe(eid(201));
    const top4Authors = ranked.slice(0, 4).map((e) => e.pubkey);
    expect(top4Authors.filter((a) => a === pk(floodAuthor)).length).toBeLessThanOrEqual(2);
  });

  it("surfaces quieter distinct community authors from recent days before a prolific poster repeats", () => {
    const now = 1_750_000_000;
    const HOUR = 3600;
    const events: NostrEvent[] = [
      makeEvent(1, 50, now - 8 * HOUR, "Frequent poster update 1"),
      makeEvent(2, 50, now - 11 * HOUR, "Frequent poster update 2"),
      makeEvent(3, 50, now - 18 * HOUR, "Frequent poster update 3"),
      makeEvent(4, 50, now - 20 * HOUR, "Frequent poster update 4"),
      makeEvent(5, 51, now - 26 * HOUR, "비트코인은 암호학의 정점이다"),
      makeEvent(6, 52, now - 72 * HOUR, "서울 비트코인 밋업 후기"),
    ];
    const ranked = rankForYouPosts(events, { nowSec: now });
    // Distinct authors (50, 51, 52) should all appear in the top 3 before author 50 gets a 2nd slot
    expect(new Set(ranked.slice(0, 3).map((e) => e.pubkey)).size).toBe(3);
  });

  it("extracts hashtags/keywords and fits non-negative Bayesian Ridge weights that lift preferred authors and topics", () => {
    const now = 1_750_000_000;
    const viewer = pk(1);
    const favAuthor = pk(2);
    const otherAuthor = pk(3);

    const sample = makeEvent(1, 2, now - 100, "Building #rust async compilers for Linux servers", [
      ["t", "rust"],
    ]);
    expect(extractForYouHashtags(sample)).toContain("rust");
    expect(extractForYouKeywords(sample)).toContain("compilers");

    // Create 10 positive + 14 negative examples to exercise full personalized Bayesian Ridge fitting
    const events: NostrEvent[] = [];
    const localSignals: LocalForYouSignal[] = [];
    for (let i = 0; i < 10; i++) {
      const ev = makeEvent(
        300 + i,
        2,
        now - (i + 1) * 3600,
        `Rust compiler performance note ${i} #rust`,
        [["t", "rust"]]
      );
      events.push(ev);
      localSignals.push({
        targetId: ev.id,
        author: favAuthor,
        kind: i % 2 === 0 ? "zap" : "like",
        at: now - (i + 1) * 3000,
        tags: ["rust"],
        keywords: ["rust", "compiler", "performance"],
      });
    }
    for (let i = 0; i < 14; i++) {
      events.push(
        makeEvent(400 + i, 3, now - (i + 1) * 3600, `Unrelated sports rumor update ${i} #sports`, [
          ["t", "sports"],
        ])
      );
    }

    const model = trainForYouLinearModel({
      viewer,
      localSignals,
      events,
      getEngagement: () => undefined,
      follows: new Set([favAuthor]),
      nowSec: now,
    });

    expect(model.stage).toBe("personalized");
    expect(model.weights).toHaveLength(FOR_YOU_FEATURE_COUNT);
    for (const w of model.weights) expect(w).toBeGreaterThanOrEqual(0);

    const candFav = makeEvent(500, 2, now - 600, "New Rust compiler release #rust", [["t", "rust"]]);
    const candOther = makeEvent(501, 3, now - 600, "Random sports match #sports", [["t", "sports"]]);
    const scores = scoreForYouLinearBatch(model, [candFav, candOther], () => undefined, new Set([favAuthor]));
    expect(scores.get(candFav.id)!).toBeGreaterThan(scores.get(candOther.id) ?? 0);

    // Verify direct solver produces non-negative bounded weights
    const f1 = new Float64Array(FOR_YOU_FEATURE_COUNT);
    f1[0] = 2.0;
    f1[4] = 1.5;
    const f0 = new Float64Array(FOR_YOU_FEATURE_COUNT);
    const fit = fitNonNegativeBayesianRidge([
      { features: f1, target: 0.9, sampleWeight: 1 },
      { features: f0, target: 0.0, sampleWeight: 1 },
    ]);
    expect(fit.intercept).toBeGreaterThanOrEqual(0.05);
    expect(fit.weights.every((w) => w >= 0)).toBe(true);
  });
});
