import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import * as nip19 from "nostr-tools/nip19";
import { finalizeEvent, getPublicKey, type VerifiedEvent } from "nostr-tools/pure";
import { test, expect } from "@playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, "..", "dist");
const SCREENSHOT_DIR = process.env.IRIS_GRAPH_SCREENSHOT_DIR || "";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".bin": "application/octet-stream",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
};

function startDistServer(dir: string): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      let filePath = path.join(dir, urlPath === "/" ? "index.html" : urlPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(dir, "index.html");
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind local test server"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function matchesFilter(ev: VerifiedEvent, filter: Record<string, unknown>): boolean {
  if (Array.isArray(filter.ids) && !filter.ids.includes(ev.id)) return false;
  if (Array.isArray(filter.kinds) && !filter.kinds.includes(ev.kind)) return false;
  if (Array.isArray(filter.authors) && !filter.authors.includes(ev.pubkey)) return false;
  for (const [k, raw] of Object.entries(filter)) {
    if (!k.startsWith("#") || !Array.isArray(raw)) continue;
    const tagName = k.slice(1);
    const wanted = new Set((raw as string[]).map((v) => v.toLowerCase()));
    const hasMatch = ev.tags.some(
      (t) => t[0] === tagName && typeof t[1] === "string" && wanted.has(t[1].toLowerCase())
    );
    if (!hasMatch) return false;
  }
  if (typeof filter.since === "number" && ev.created_at < filter.since) return false;
  if (typeof filter.until === "number" && ev.created_at > filter.until) return false;
  return true;
}

function startMockRelay(seedEvents: VerifiedEvent[]): Promise<{
  url: string;
  topicFilters: Record<string, unknown>[];
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const topicFilters: Record<string, unknown>[] = [];
    wss.once("error", reject);
    wss.once("listening", () => {
      const addr = wss.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind mock relay"));
        return;
      }
      wss.on("connection", (ws) => {
        ws.on("message", (raw) => {
          let msg: unknown;
          try {
            msg = JSON.parse(raw.toString("utf8"));
          } catch {
            return;
          }
          if (!Array.isArray(msg) || msg.length < 2) return;
          if (msg[0] === "REQ") {
            const subId = String(msg[1]);
            const filters = msg.slice(2) as Record<string, unknown>[];
            const sent = new Set<string>();
            for (const f of filters) {
              if (Array.isArray(f["#t"])) topicFilters.push(f);
              const limit = typeof f.limit === "number" ? f.limit : Infinity;
              let count = 0;
              for (const ev of seedEvents) {
                if (sent.has(ev.id)) continue;
                if (!matchesFilter(ev, f)) continue;
                sent.add(ev.id);
                ws.send(JSON.stringify(["EVENT", subId, ev]));
                count++;
                if (count >= limit) break;
              }
            }
            ws.send(JSON.stringify(["EOSE", subId]));
          }
        });
      });
      resolve({
        url: `ws://127.0.0.1:${addr.port}`,
        topicFilters,
        close: () => new Promise<void>((res) => wss.close(() => res())),
      });
    });
  });
}

test.describe("Embeds, ProfileCard layout, Hashtree index setting, and People strips", () => {
  let server: http.Server;
  let baseUrl = "";
  let relay: { url: string; topicFilters: Record<string, unknown>[]; close: () => Promise<void> };

  const authorSk = new Uint8Array(32).fill(21);
  const authorPk = getPublicKey(authorSk);
  const authorNpub = nip19.npubEncode(authorPk);

  const quotedSk = new Uint8Array(32).fill(22);
  const quotedPk = getPublicKey(quotedSk);

  const nowSec = Math.floor(Date.now() / 1000) - 120;

  const quotedProfile = finalizeEvent(
    {
      kind: 0,
      created_at: nowSec - 300,
      tags: [],
      content: JSON.stringify({ name: "Quoted Alice", about: "Quoted author" }),
    },
    quotedSk
  );
  const quotedNote = finalizeEvent(
    {
      kind: 1,
      created_at: nowSec - 200,
      tags: [],
      content: "Original quoted insight inside inline note embed.",
    },
    quotedSk
  );
  const quotedNevent = nip19.neventEncode({ id: quotedNote.id, author: quotedPk });

  const authorProfile = finalizeEvent(
    {
      kind: 0,
      created_at: nowSec - 250,
      tags: [],
      content: JSON.stringify({ name: "Embed Tester", about: "Testing all embeds" }),
    },
    authorSk
  );
  const richEmbedPost = finalizeEvent(
    {
      kind: 1,
      created_at: nowSec - 30,
      tags: [["q", quotedNote.id]],
      content: [
        "Great post plus video and audio!",
        `nostr:${quotedNevent}`,
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://cdn.example.com/podcast-sample.mp3",
      ].join("\n"),
    },
    authorSk
  );
  const sensitivePost = finalizeEvent(
    {
      kind: 1,
      created_at: nowSec - 60,
      tags: [["content-warning", "Spoiler warning"]],
      content: "Spoiler media https://cdn.example.com/spoiler-photo.jpg",
    },
    authorSk
  );

  // Build 28 synthetic #coffee authors & posts + viewer contact list so TopicCard tests
  // infinite horizontal People scrolling (>24) + Shuffle + topic feed deterministically.
  const viewerSk = new Uint8Array(32).fill(25);
  const viewerPk = getPublicKey(viewerSk);
  const viewerNpub = nip19.npubEncode(viewerPk);
  const viewerNsec = nip19.nsecEncode(viewerSk);

  const coffeeEvents: VerifiedEvent[] = [];
  const followTags: string[][] = [["p", authorPk], ["p", quotedPk]];
  for (let i = 0; i < 28; i++) {
    const sk = new Uint8Array(32).fill(40 + i);
    const pk = getPublicKey(sk);
    followTags.push(["p", pk]);
    coffeeEvents.push(
      finalizeEvent(
        {
          kind: 0,
          created_at: nowSec - 500,
          tags: [],
          content: JSON.stringify({ name: `Barista ${String(i + 1).padStart(2, "0")}` }),
        },
        sk
      ),
      finalizeEvent(
        {
          kind: 1,
          created_at: nowSec - 10 - i * 5,
          tags: [["t", "coffee"]],
          content: `Morning pour-over #${i + 1} #coffee`,
        },
        sk
      )
    );
  }
  const strangerSk = new Uint8Array(32).fill(99);
  const strangerCoffeePost = finalizeEvent(
    {
      kind: 1,
      created_at: nowSec - 1,
      tags: [["t", "coffee"]],
      content: "Unapproved stranger spam #coffee",
    },
    strangerSk
  );
  const viewerContacts = finalizeEvent(
    {
      kind: 3,
      created_at: nowSec - 5,
      tags: followTags,
      content: "",
    },
    viewerSk
  );

  test.beforeAll(async () => {
    if (!fs.existsSync(path.join(DIST_DIR, "index.html"))) {
      execSync("pnpm run build", {
        cwd: path.resolve(__dirname, ".."),
        stdio: "inherit",
      });
    }
    const started = await startDistServer(DIST_DIR);
    server = started.server;
    baseUrl = started.baseUrl;
    relay = await startMockRelay([
      quotedProfile,
      quotedNote,
      authorProfile,
      richEmbedPost,
      sensitivePost,
      strangerCoffeePost,
      viewerContacts,
      ...coffeeEvents,
    ]);
  });

  test.afterAll(async () => {
    await relay?.close();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  test("ProfileCard row alignment, no Media tab, Settings Hashtree index toggle, and ClusterCard People infinite shuffle", async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => /[1-9][0-9,]*\s+stars/.test(document.body.innerText || ""),
      null,
      { timeout: 25_000 }
    );

    // 1. Open root ProfileCard and verify distance + cluster pill share a row,
    //    Iris button shares a row with Tip, and Media tab is absent.
    await page.getByTestId("topbar-viewing-as-toggle").click();
    const activeCard = page.locator('[data-card-active="true"]');
    const distBadge = activeCard.getByTestId("profile-distance-badge");
    const clusterBadge = activeCard.getByTestId("profile-cluster-badge");
    const tipBtn = activeCard.getByTestId("profile-tip-btn");
    const irisBtn = activeCard.getByTestId("profile-open-iris-btn");

    await expect(distBadge).toBeVisible();
    await expect(clusterBadge).toBeVisible();
    await expect(tipBtn).toBeVisible();
    await expect(irisBtn).toBeVisible();

    const [distBox, clusterBox, tipBox, irisBox] = await Promise.all([
      distBadge.boundingBox(),
      clusterBadge.boundingBox(),
      tipBtn.boundingBox(),
      irisBtn.boundingBox(),
    ]);
    expect(distBox && clusterBox && Math.abs(distBox.y - clusterBox.y)).toBeLessThan(12);
    expect(tipBox && irisBox && Math.abs(tipBox.y - irisBox.y)).toBeLessThan(12);

    // Ensure no redundant Media tab exists (grid switcher handles media-only filtering)
    await expect(activeCard.getByTestId("profile-tab-media")).toHaveCount(0);
    await expect(activeCard.getByTestId("feed-view-media-grid")).toBeVisible();

    if (SCREENSHOT_DIR) {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "01-profile-card.png") });
    }

    // 2. Click cluster badge -> ClusterCard with "People" strip (not "Core people"), Shuffle, infinite scroll, no Media tab
    await clusterBadge.click();
    const clusterCard = page.locator('[data-card-active="true"] [data-testid="cluster-topic-card"]');
    await expect(clusterCard).toBeVisible();
    const clusterPeopleStrip = clusterCard.getByTestId("cluster-people-strip");
    await expect(clusterPeopleStrip).toBeVisible();
    await expect(clusterPeopleStrip).toContainText("People");
    await expect(clusterPeopleStrip).not.toContainText("Core people");
    await expect(clusterCard.getByTestId("cluster-tab-media")).toHaveCount(0);

    // Any cluster hashtag pills should be lowercased (e.g. #bitcoin, not #Bitcoin)
    const topicPillTexts = await clusterCard
      .getByTestId("cluster-card-topic-btn")
      .evaluateAll((els) => els.map((el) => (el.textContent || "").trim()));
    for (const pill of topicPillTexts) {
      expect(pill).toBe(pill.toLowerCase());
    }

    const stripLinks = clusterPeopleStrip.locator("a");
    await expect.poll(async () => stripLinks.count()).toBeGreaterThanOrEqual(12);
    const beforeShuffle = await stripLinks.evaluateAll((els) =>
      els.slice(0, 8).map((a) => a.getAttribute("href") || "")
    );

    const shuffleBtn = clusterCard.getByTestId("cluster-shuffle-btn");
    await expect(shuffleBtn).toBeVisible();
    await shuffleBtn.click();
    await expect
      .poll(async () =>
        stripLinks.evaluateAll((els) => els.slice(0, 8).map((a) => a.getAttribute("href") || ""))
      )
      .not.toEqual(beforeShuffle);

    // Scroll strip to right edge to verify infinite loading beyond initial page of 24
    const initialCount = await stripLinks.count();
    if (initialCount >= 24) {
      const scroller = clusterPeopleStrip.locator(".overflow-x-auto");
      await scroller.evaluate((el) => {
        el.scrollLeft = el.scrollWidth;
      });
      await expect.poll(async () => stripLinks.count(), { timeout: 5_000 }).toBeGreaterThan(initialCount);
    }

    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "02-cluster-card.png") });
    }

    // 3. Settings -> Network & Relays: Hashtree Nostr index toggle enabled by default & persists
    await page.getByTestId("topbar-menu-btn").click();
    await page.getByTestId("menu-item-network").click();
    const htToggle = page.getByTestId("settings-hashtree-index-toggle");
    await expect(htToggle).toBeVisible();
    await expect(htToggle).toBeChecked();

    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "03-settings-network.png") });
    }

    await htToggle.uncheck();
    await expect(htToggle).not.toBeChecked();
    const storedOff = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("iris.graph.settings.v1") || "{}")
    );
    expect(storedOff.useHashtreeIndex).toBe(false);

    await htToggle.check();
    await expect(htToggle).toBeChecked();
    const storedOn = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("iris.graph.settings.v1") || "{}")
    );
    expect(storedOn.useHashtreeIndex).toBe(true);

    await context.close();
    expect(pageErrors).toEqual([]);
  });

  test("renders inline Nostr quote, YouTube iframe, audio, and sensitive gate embeds + TopicCard People strip & feed", async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const relayUrl = relay.url;
    await page.addInitScript(
      ({ rUrl, pk, npub, nsec }) => {
        localStorage.setItem(
          "iris.graph.settings.v1",
          JSON.stringify({
            relays: [rUrl],
            disabledRelays: [],
            useHashtreeIndex: false,
            enableP2P: false,
            refreshProfiles: false,
            relayGraphUpdates: true,
            liveEnabled: false,
            graphNodeLimit: 1000,
          })
        );
        localStorage.setItem(
          "iris.graph.accounts.v1",
          JSON.stringify([
            {
              pubkey: pk,
              npub,
              method: "nsec",
              nsec,
              name: "Test Viewer",
              createdAt: Date.now(),
            },
          ])
        );
        localStorage.setItem("iris.graph.activeAccount.v1", pk);
      },
      { rUrl: relayUrl, pk: viewerPk, npub: viewerNpub, nsec: viewerNsec }
    );

    // 1. Open author profile with rich embeds (inline quote + YouTube + audio + sensitive gate)
    await page.goto(`${baseUrl}/${authorNpub}`, { waitUntil: "domcontentloaded" });
    // Wait until Test Viewer's kind-3 follows (31 stars = viewer + 30 follows) are ingested into the graph
    await page.waitForFunction(
      () => /\b31\s+stars/.test(document.body.innerText || ""),
      null,
      { timeout: 20_000 }
    );
    const activeCard = page.locator('[data-card-active="true"]');

    const quoteCard = activeCard.getByTestId("note-inline-quote");
    await expect(quoteCard).toBeVisible({ timeout: 15_000 });
    await expect(quoteCard).toContainText("Original quoted insight inside inline note embed.");

    const youtubeBox = activeCard.getByTestId("note-youtube-embed");
    await expect(youtubeBox).toBeVisible();
    await expect(youtubeBox.locator("iframe")).toHaveAttribute(
      "src",
      "https://www.youtube.com/embed/dQw4w9WgXcQ"
    );

    const audioBox = activeCard.getByTestId("note-audio-embed");
    await expect(audioBox).toBeVisible();
    await expect(audioBox.locator("audio")).toHaveCount(1);

    const sensitiveGate = activeCard.getByTestId("sensitive-media-gate");
    await expect(sensitiveGate).toBeVisible();
    await expect(sensitiveGate).toContainText("Spoiler warning");

    if (SCREENSHOT_DIR) {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await activeCard.getByTestId("profile-posts-section").scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "04-embeds-feed.png") });
    }

    // Reveal sensitive media on click
    await sensitiveGate.click();
    await expect(sensitiveGate).toHaveCount(0);

    // Clicking the inline quote card opens the quoted post's ThreadCard
    await quoteCard.click();
    const threadMain = page.locator('[data-card-active="true"] [data-testid="thread-main-note"]');
    await expect(threadMain).toBeVisible({ timeout: 10_000 });
    await expect(threadMain).toContainText("Original quoted insight inside inline note embed.");

    // 2. Navigate to /t/coffee and verify TopicCard has infinite People strip + Shuffle + feed below
    const searchInput = page.locator('input[placeholder*="Search"]');
    await searchInput.fill("#coffee");
    await searchInput.press("Enter");
    await expect(page).toHaveURL(/\/t\/coffee$/);

    const topicCard = page.locator('[data-card-active="true"] [data-testid="topic-view-card"]');
    await expect(topicCard).toBeVisible({ timeout: 10_000 });

    const topicPeopleStrip = topicCard.getByTestId("topic-people-strip");
    await expect(topicPeopleStrip).toBeVisible({ timeout: 15_000 });
    await expect(topicPeopleStrip).toContainText("People");

    const topicLinks = topicPeopleStrip.locator("a");
    await expect.poll(async () => topicLinks.count(), { timeout: 10_000 }).toBeGreaterThanOrEqual(24);
    const beforeTopicShuffle = await topicLinks.evaluateAll((els) =>
      els.slice(0, 8).map((a) => a.getAttribute("href") || "")
    );

    // Scroll right to verify infinite horizontal loading past 24 -> 28
    await topicPeopleStrip.locator(".overflow-x-auto").evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
    });
    await expect.poll(async () => topicLinks.count(), { timeout: 5_000 }).toBe(28);

    // Click Shuffle and verify order changes
    await topicCard.getByTestId("topic-shuffle-btn").click();
    await expect
      .poll(async () =>
        topicLinks.evaluateAll((els) => els.slice(0, 8).map((a) => a.getAttribute("href") || ""))
      )
      .not.toEqual(beforeTopicShuffle);

    // Verify full feed renders under the People strip (with NO Media tab), queries #t across all
    // users (no `authors` cap), includes approved users, and excludes out-of-graph strangers.
    const topicFeed = topicCard.getByTestId("topic-posts-section");
    await expect(topicFeed).toBeVisible();
    await expect(topicCard.getByTestId("topic-tab-media")).toHaveCount(0);
    await expect
      .poll(async () => topicFeed.getByTestId("profile-post-item").count(), { timeout: 10_000 })
      .toBeGreaterThan(0);
    await expect(topicFeed).toContainText("Morning pour-over");
    await expect(topicFeed).not.toContainText("Unapproved stranger spam");
    expect(relay.topicFilters.length).toBeGreaterThan(0);
    expect(relay.topicFilters.every((f) => f.authors === undefined)).toBe(true);

    // Cold direct load of /t/coffee waits for social graph readiness before caching/showing posts
    const coldTopicPage = await context.newPage();
    coldTopicPage.on("pageerror", (err) => pageErrors.push(err.message));
    await coldTopicPage.goto(`${baseUrl}/t/coffee`, { waitUntil: "domcontentloaded" });
    const coldFeed = coldTopicPage
      .locator('[data-card-active="true"] [data-testid="topic-view-card"]')
      .getByTestId("topic-posts-section");
    await expect(coldFeed).toBeVisible({ timeout: 10_000 });
    await expect
      .poll(async () => coldFeed.getByTestId("profile-post-item").count(), { timeout: 15_000 })
      .toBeGreaterThan(0);
    await expect(coldFeed).toContainText("Morning pour-over");
    await expect(coldFeed).not.toContainText("Unapproved stranger spam");
    await coldTopicPage.close();

    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "05-topic-card.png") });
    }

    await context.close();
    expect(pageErrors).toEqual([]);
  });
});
