import { describe, expect, it } from "vitest";
import {
  computeClusterTopicLabels,
  detectPostLanguage,
  expandTopicSearchTags,
  stripPostNoise,
  type ClusterSampleRequest,
} from "../src/utils/clusterTopicLabeler";
import { encodeTopicRoutePath, extractSelectedUser, extractTopicTag } from "../src/utils/router";
import { normalizeTopicTag } from "../src/utils/topicFocus";
import type { SampledAuthorPost } from "../src/utils/liveNostr";

function post(
  pubkey: string,
  content: string,
  hashtags: string[] = [],
  id = `${pubkey}-${Math.random().toString(36).slice(2, 8)}`
): SampledAuthorPost {
  return {
    id,
    pubkey,
    kind: 1,
    created_at: 1_750_000_000,
    content,
    tags: hashtags.map((t) => ["t", t]),
  };
}

describe("stripPostNoise", () => {
  it("strips URLs, nostr bech32 entities, invoices, and cashu tokens while keeping readable words", () => {
    const cleaned = stripPostNoise(
      "Check out https://example.com/bitcoin nostr:npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq lnbc100u1p0xyz lightning nodes are great!"
    );
    expect(cleaned).not.toContain("https://");
    expect(cleaned).not.toContain("npub1");
    expect(cleaned).not.toContain("lnbc100");
    expect(cleaned).toContain("lightning");
    expect(cleaned).toContain("nodes");
  });
});

describe("detectPostLanguage", () => {
  it("detects non-Latin scripts cleanly without external dependencies", () => {
    expect(detectPostLanguage("おはようございます！今日もビットコインとノスター楽しいですね")).toBe("ja");
    expect(detectPostLanguage("今天天气真好，我们去吃火锅吧，大家晚上好")).toBe("zh");
    expect(detectPostLanguage("안녕하세요 오늘 날씨가 정말 좋네요 커피 한잔 마시고 있어요")).toBe("ko");
    expect(detectPostLanguage("Привет всем! Сегодня отличная погода и новости о биткоине")).toBe("ru");
    expect(detectPostLanguage("مرحبا بالجميع اليوم الطقس جميل جدا في المدينة")).toBe("ar");
  });

  it("distinguishes Latin-script languages via function words and diacritics", () => {
    expect(
      detectPostLanguage("Não sei você, mas isso está muito bom também aqui no Brasil hoje!")
    ).toBe("pt");
    expect(
      detectPostLanguage("Hola amigos, pero creo que esto también está muy bien porque siempre vamos")
    ).toBe("es");
    expect(
      detectPostLanguage("Ich glaube nicht, dass das heute für uns alle schon wieder klappt")
    ).toBe("de");
    expect(
      detectPostLanguage("Bonjour tout le monde, je pense que nous sommes très heureux avec cette idée")
    ).toBe("fr");
    expect(
      detectPostLanguage("Ahoj všichni, dnes jsem taky viděl že jsme na tom docela dobře")
    ).toBe("cs");
    expect(
      detectPostLanguage("This is why people should build open protocols with their friends today")
    ).toBe("en");
  });

  it("abstains on URL-only, emoji-only, or ultra-short posts", () => {
    expect(detectPostLanguage("gm")).toBeNull();
    expect(detectPostLanguage("https://image.nostr.build/abcdef.png")).toBeNull();
    expect(detectPostLanguage("🔥🔥⚡⚡")).toBeNull();
  });
});

describe("computeClusterTopicLabels", () => {
  it("extracts language + distinctive author-weighted topics and suppresses single-author spam and global boilerplate", () => {
    const clusters: ClusterSampleRequest[] = [
      { clusterId: 0, size: 120, authors: ["b1", "b2", "b3", "b4"] },
      { clusterId: 1, size: 95, authors: ["j1", "j2", "j3", "j4"] },
      { clusterId: 2, size: 80, authors: ["p1", "p2", "p3", "p4"] },
      { clusterId: 3, size: 65, authors: ["d1", "d2", "d3", "d4"] },
    ];

    const postsByAuthor = new Map<string, SampledAuthorPost[]>([
      // Cluster 0: English Bitcoin / Lightning devs, plus one spammer repeating "bananacoin" 10x
      [
        "b1",
        [
          post("b1", "Running a new lightning node with bitcoin channel liquidity today", ["bitcoin", "lightning"]),
          post("b1", "gm nostr! bitcoin fees are low right now, check https://mempool.space", ["bitcoin"]),
          ...Array.from({ length: 8 }, () => post("b1", "bananacoin bananacoin #bananacoin", ["bananacoin"])),
        ],
      ],
      [
        "b2",
        [
          post("b2", "Just opened three lightning channels on my bitcoin node, this is smooth", ["lightning"]),
          post("b2", "gm nostr people, bitcoin self-custody hardware wallet update"),
        ],
      ],
      [
        "b3",
        [
          post("b3", "Testing bitcoin lightning zaps and bolt12 offers with the team today", ["bitcoin", "lightning"]),
        ],
      ],
      [
        "b4",
        [
          post("b4", "Why bitcoin and lightning are the best open monetary network for everyone", ["bitcoin"]),
        ],
      ],

      // Cluster 1: Japanese art / photography community
      [
        "j1",
        [
          post("j1", "おはようございます！今日もイラスト描いています #art", ["art"]),
          post("j1", "新しい絵が完成しました、見てください！ #illustration", ["illustration"]),
        ],
      ],
      [
        "j2",
        [
          post("j2", "こんばんは！最近描いたイラストと写真をアップします #art", ["art"]),
        ],
      ],
      [
        "j3",
        [
          post("j3", "おはよう！今日もみんなで楽しく絵を描こう #art", ["art"]),
        ],
      ],
      [
        "j4",
        [
          post("j4", "コーヒー飲みながらイラスト作業中です、おはようございます"),
        ],
      ],

      // Cluster 2: Portuguese Bitcoin community
      [
        "p1",
        [
          post("p1", "Bom dia pessoal! Não sei você mas hoje o bitcoin está muito forte no Brasil", ["bitcoin"]),
        ],
      ],
      [
        "p2",
        [
          post("p2", "Isso também é muito importante para quem usa bitcoin e carteira própria aqui", ["bitcoin"]),
        ],
      ],
      [
        "p3",
        [
          post("p3", "Tudo certo por aqui, agora vamos falar sobre bitcoin e liberdade financeira", ["bitcoin"]),
        ],
      ],
      [
        "p4",
        [
          post("p4", "Obrigado a todos! Sempre bom aprender mais sobre bitcoin com vocês"),
        ],
      ],

      // Cluster 3: English Rust / Linux / Open Source builders
      [
        "d1",
        [
          post("d1", "Shipping a new rust crate for async linux networking with zero allocations", ["rust", "linux"]),
        ],
      ],
      [
        "d2",
        [
          post("d2", "I love how fast rust compiles on linux workstations when using mold", ["rust", "linux"]),
        ],
      ],
      [
        "d3",
        [
          post("d3", "Debugging kernel drivers on linux and rewriting our CLI parser in rust", ["rust"]),
        ],
      ],
      [
        "d4",
        [
          post("d4", "Open source linux tooling written in rust makes my workflow so much faster", ["linux"]),
        ],
      ],
    ]);

    const labels = computeClusterTopicLabels(clusters, postsByAuthor);

    const c0 = labels.get(0);
    expect(c0).toBeDefined();
    expect(c0?.language).toBe("en");
    expect(c0?.label).toContain("Lightning");
    expect(c0?.label.toLowerCase()).not.toContain("bananacoin");
    expect(c0?.label.toLowerCase()).not.toContain("nostr");

    const c1 = labels.get(1);
    expect(c1).toBeDefined();
    expect(c1?.language).toBe("ja");
    expect(c1?.label).toBe("Japanese · Art");

    const c2 = labels.get(2);
    expect(c2).toBeDefined();
    expect(c2?.language).toBe("pt");
    expect(c2?.label).toBe("Portuguese · Bitcoin");

    const c3 = labels.get(3);
    expect(c3).toBeDefined();
    expect(c3?.language).toBe("en");
    expect(c3?.label).toContain("Rust");
    expect(c3?.label).toContain("Linux");
  });

  it("never leaks contractions or random everyday English words and detects bilingual German / mixed-script Japanese clusters", () => {
    const clusters: ClusterSampleRequest[] = [
      { clusterId: 0, size: 100, authors: ["e1", "e2", "e3", "e4"] },
      { clusterId: 1, size: 90, authors: ["g1", "g2", "g3", "g4"] },
      { clusterId: 2, size: 80, authors: ["j1", "j2", "j3", "j4"] },
    ];

    const postsByAuthor = new Map<string, SampledAuthorPost[]>([
      // Cluster 0: authors repeat contractions & generic adjectives alongside Coffee
      [
        "e1",
        [
          post("e1", "That's why I can't believe this entire close issue is fine, anyway fresh coffee time"),
          post("e1", "Original million practical control extension presented today with espresso"),
        ],
      ],
      [
        "e2",
        [
          post("e2", "I can't agree, that's an entire close issue, let's grab coffee instead"),
          post("e2", "Nothing like morning espresso and coffee beans"),
        ],
      ],
      [
        "e3",
        [
          post("e3", "That's fine! Brewing coffee right now"),
        ],
      ],
      [
        "e4",
        [
          post("e4", "Can't start the day without coffee and espresso"),
        ],
      ],

      // Cluster 1: bilingual German + English Bitcoin cluster (2 mostly German, 2 half-German/half-English)
      [
        "g1",
        [
          post("g1", "Es gibt jetzt wieder gute Nachrichten für Bitcoin in Deutschland!"),
          post("g1", "Ich glaube nicht, dass wir das heute noch schaffen"),
        ],
      ],
      [
        "g2",
        [
          post("g2", "Guten Morgen zusammen! Das ist wirklich einfach genial für uns alle"),
          post("g2", "Bitcoin funktioniert immer besser jetzt"),
        ],
      ],
      [
        "g3",
        [
          post("g3", "This is why people should run their own Bitcoin node today"),
          post("g3", "Gibt es jetzt eigentlich schon ein Update dafür?"),
        ],
      ],
      [
        "g4",
        [
          post("g4", "Just tested a new Lightning wallet with my friends this morning"),
          post("g4", "Sehr schön, ich bin heute auch dabei!"),
        ],
      ],

      // Cluster 2: mixed English/Japanese posts ("GM! おはよう")
      [
        "j1",
        [post("j1", "GM Nostr! おはようございます 今日もよろしくお願いします")],
      ],
      [
        "j2",
        [post("j2", "gm everyone! こんばんは、コーヒー飲んでいます")],
      ],
      [
        "j3",
        [post("j3", "GM! 今日はいい天気ですね")],
      ],
      [
        "j4",
        [post("j4", "Bitcoin おはようございます！")],
      ],
    ]);

    const labels = computeClusterTopicLabels(clusters, postsByAuthor);

    const c0 = labels.get(0);
    expect(c0?.label).toBe("Coffee");
    expect(c0?.label.toLowerCase()).not.toContain("can't");
    expect(c0?.label.toLowerCase()).not.toContain("that'");
    expect(c0?.label.toLowerCase()).not.toContain("entire");
    expect(c0?.label.toLowerCase()).not.toContain("issue");

    const c1 = labels.get(1);
    expect(c1?.language).toBe("de");
    expect(c1?.label).toContain("German");
    expect(c1?.label.toLowerCase()).not.toContain("gibt");
    expect(c1?.label.toLowerCase()).not.toContain("jetzt");

    const c2 = labels.get(2);
    expect(c2?.language).toBe("ja");
    expect(c2?.label).toContain("Japanese");
  });

  it("enforces honest headline consensus so 2 random mentions among 12 Bitcoin authors do not mislabel the cluster", () => {
    const authors = Array.from({ length: 12 }, (_, i) => `a${i}`);
    const otherAuthors = Array.from({ length: 12 }, (_, i) => `b${i}`);
    const clusters: ClusterSampleRequest[] = [
      { clusterId: 0, size: 3000, authors },
      { clusterId: 1, size: 2500, authors: otherAuthors },
    ];
    const postsByAuthor = new Map<string, SampledAuthorPost[]>();
    for (let i = 0; i < 12; i++) {
      const extra = i < 2 ? " Also tried linux on a laptop today." : "";
      postsByAuthor.set(`a${i}`, [
        post(`a${i}`, `Stacking bitcoin sats and running my own node every day.${extra}`, ["bitcoin"]),
      ]);
      postsByAuthor.set(`b${i}`, [
        post(`b${i}`, "Sharing landscape photography and camera shots from the weekend", ["photography"]),
      ]);
    }

    const labels = computeClusterTopicLabels(clusters, postsByAuthor);
    const c0 = labels.get(0);
    expect(c0?.label).toBe("Bitcoin");
    expect(c0?.label.toLowerCase()).not.toContain("linux");
    // Minor secondary mentions remain inspectable in topTerms for hover/click detail cards
    expect(c0?.topTerms.some((t) => t.term === "linux")).toBe(true);
    expect(c0?.coreAuthors.length).toBe(12);

    const c1 = labels.get(1);
    expect(c1?.label).toBe("Photography");
  });

  it("falls back to prominent organic #hashtags when no pre-made category matches", () => {
    const authors = Array.from({ length: 10 }, (_, i) => `m${i}`);
    const clusters: ClusterSampleRequest[] = [{ clusterId: 0, size: 500, authors }];
    const postsByAuthor = new Map<string, SampledAuthorPost[]>();
    const filler = [
      "Good morning everyone, hope your week is going well",
      "Just got back home after a long walk outside",
      "Trying to catch up on everything from yesterday",
      "Really nice weather around here this afternoon",
      "Thinking about what to work on next weekend",
      "Thanks everyone for all the kind replies today",
      "Almost ready to call it a night and get some rest",
      "Always glad to see familiar faces back online",
    ];
    for (let i = 0; i < 10; i++) {
      if (i < 2) {
        postsByAuthor.set(`m${i}`, [
          post(`m${i}`, "Testing off-grid solar repeater nodes today #offgridmesh", ["offgridmesh"]),
        ]);
      } else {
        postsByAuthor.set(`m${i}`, [post(`m${i}`, filler[i - 2])]);
      }
    }

    const labels = computeClusterTopicLabels(clusters, postsByAuthor);
    const c0 = labels.get(0);
    expect(c0?.label).toBe("#offgridmesh");
  });

  it("suppresses network-wide ambient Bitcoin repetition across multi-cluster graphs while keeping pure Bitcoin clusters honest", () => {
    const specialties: Array<{
      id: number;
      lang?: string;
      text: string;
      tag?: string;
      expected: string;
    }> = [
      { id: 0, text: "Stacking bitcoin sats and watching the blocks today", tag: "bitcoin", expected: "Bitcoin" },
      { id: 1, text: "Recording our podcast episode on fountain and value4value today", tag: "podcasts", expected: "Podcasts" },
      { id: 2, text: "Sharing landscape photography from my camera lens hike", tag: "photography", expected: "Photography" },
      { id: 3, text: "Harvesting tomatoes from the homestead garden permaculture bed", tag: "gardening", expected: "Gardening" },
      { id: 4, text: "Shipping rust and linux kernel tooling on github today", tag: "rust", expected: "Rust" },
      { id: 5, text: "Não sei você mas hoje tudo está muito bom mesmo por aqui", expected: "Portuguese" },
      { id: 6, text: "おはようございます！今日もゲーム配信しています", expected: "Japanese · Gaming" },
    ];

    const clusters: ClusterSampleRequest[] = specialties.map((s) => ({
      clusterId: s.id,
      size: 2000,
      authors: Array.from({ length: 8 }, (_, idx) => `c${s.id}a${idx}`),
    }));

    const postsByAuthor = new Map<string, SampledAuthorPost[]>();
    for (const s of specialties) {
      for (let i = 0; i < 8; i++) {
        const pk = `c${s.id}a${i}`;
        const posts: SampledAuthorPost[] = [];
        // Half of every cluster casually mentions Bitcoin (ambient Nostr background)
        if (i < 5) {
          posts.push(post(pk, "Also stacked some bitcoin sats on nostr today", ["bitcoin"]));
        }
        // Only 3-4 authors discuss the cluster's distinctive specialty (or all 8 for language clusters)
        if (s.id === 5 || s.id === 6 || i < 4) {
          posts.push(post(pk, s.text, s.tag ? [s.tag] : []));
        } else {
          posts.push(post(pk, "Good morning everyone, hope your week is going well"));
        }
        postsByAuthor.set(pk, posts);
      }
    }

    const labels = computeClusterTopicLabels(clusters, postsByAuthor);
    expect(labels.get(0)?.label).toBe("Bitcoin");
    expect(labels.get(1)?.label).toBe("Podcasts");
    expect(labels.get(1)?.label).not.toContain("Bitcoin");
    expect(labels.get(2)?.label).toBe("Photography");
    expect(labels.get(2)?.label).not.toContain("Bitcoin");
    expect(labels.get(3)?.label).toBe("Gardening");
    expect(labels.get(3)?.label).not.toContain("Bitcoin");
    expect(labels.get(4)?.label).toContain("Rust");
    expect(labels.get(4)?.label).not.toContain("Bitcoin");
    expect(labels.get(5)?.label).toBe("Portuguese");
    expect(labels.get(6)?.label).toBe("Japanese · Gaming");
    // Ambient Bitcoin remains visible in topTerms for inspection even when suppressed from the badge
    expect(labels.get(1)?.topTerms.some((t) => t.term === "bitcoin")).toBe(true);
  });

  it("normalizes and expands hashtag search queries cleanly", () => {
    expect(normalizeTopicTag("  #Photography! ")).toBe("photography");
    expect(expandTopicSearchTags("#coffee")).toEqual(["coffee", "coffeestr", "coffeechain"]);
    expect(expandTopicSearchTags("#meshtastic")).toEqual(["meshtastic"]);
  });

  it("parses and encodes /t/<tag> topic routes cleanly without colliding with user routes", () => {
    expect(extractTopicTag("/t/coffee")).toBe("coffee");
    expect(extractTopicTag("/T/Bitcoin/")).toBe("bitcoin");
    expect(extractTopicTag("/t/%E3%82%B3%E3%83%BC%E3%83%92%E3%83%BC")).toBe("コーヒー");
    expect(extractTopicTag("/npub1abc")).toBeUndefined();
    expect(extractTopicTag("/t/a/b")).toBeUndefined();
    expect(extractTopicTag("/t/")).toBeUndefined();
    expect(extractSelectedUser("/t/coffee")).toBeUndefined();
    expect(encodeTopicRoutePath("#Coffee!")).toBe("/t/coffee");
    expect(encodeTopicRoutePath("#コーヒー")).toBe("/t/%E3%82%B3%E3%83%BC%E3%83%92%E3%83%BC");
    expect(encodeTopicRoutePath("   ")).toBe("/");
  });

  it("caches per-author extracted features so repeated multi-cluster recomputes stay fast and deterministic", () => {
    const clusters: ClusterSampleRequest[] = [];
    const postsByAuthor = new Map<string, SampledAuthorPost[]>();
    for (let c = 0; c < 60; c++) {
      const authors: string[] = [];
      for (let a = 0; a < 12; a++) {
        const pk = `perf_${c}_${a}`;
        authors.push(pk);
        postsByAuthor.set(pk, [
          post(pk, `Building rust linux nostr tools with bitcoin lightning sats #topic${c}`, [`topic${c}`]),
          post(pk, `Sharing photography and coffee notes from the garden today https://example.com/${c}/${a}`),
          post(pk, `Podcast episode on economics privacy and self-custody hardware wallets`),
          post(pk, `Good morning everyone, testing distributed mesh radio relays`),
        ]);
      }
      clusters.push({ clusterId: c, size: 1000 - c * 10, authors });
    }

    const first = computeClusterTopicLabels(clusters, postsByAuthor);
    const t0 = performance.now();
    const second = computeClusterTopicLabels(clusters, postsByAuthor);
    const elapsedMs = performance.now() - t0;

    expect(second.size).toBe(first.size);
    expect(second.get(0)?.label).toBe(first.get(0)?.label);
    expect(second.get(59)?.label).toBe(first.get(59)?.label);
    // Cached recompute across 60 clusters (720 authors, 2,880 posts) should complete in a few ms
    expect(elapsedMs).toBeLessThan(60);
  });

  it("deduplicates topTerms by normalized searchTag so #siamstr never renders twice", () => {
    const clusters: ClusterSampleRequest[] = [
      { clusterId: 0, size: 1800, authors: ["t1", "t2", "t3", "t4"] },
    ];
    const postsByAuthor = new Map<string, SampledAuthorPost[]>([
      ["t1", [post("t1", "สวัสดีตอนเช้าทุกคน #siamstr #siam_str", ["siamstr", "siam_str"])]],
      ["t2", [post("t2", "วันนี้กินกาแฟอร่อยมาก #siamstr #siam_str", ["siamstr", "siam_str"])]],
      ["t3", [post("t3", "คุยเรื่องบิทคอยน์กันครับ #siamstr #siam_str", ["siamstr", "siam_str"])]],
      ["t4", [post("t4", "ยินดีต้อนรับสู่ชุมชน #siamstr", ["siamstr"])]],
    ]);
    const res = computeClusterTopicLabels(clusters, postsByAuthor).get(0);
    expect(res).toBeDefined();
    const searchTags = res!.topTerms.map((t) => t.searchTag.toLowerCase());
    expect(searchTags.filter((t) => t === "siamstr")).toHaveLength(1);
    expect(new Set(searchTags).size).toBe(searchTags.length);
  });
});
