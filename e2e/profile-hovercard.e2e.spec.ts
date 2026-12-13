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
const SCREENSHOT_DIR = process.env.IRIS_GRAPH_HOVERCARD_SCREENSHOT_DIR || "";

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
  if (Array.isArray(filter["#e"])) {
    const wanted = new Set(filter["#e"] as string[]);
    if (!ev.tags.some((t) => t[0] === "e" && wanted.has(t[1]))) return false;
  }
  if (Array.isArray(filter["#p"])) {
    const wanted = new Set(filter["#p"] as string[]);
    if (!ev.tags.some((t) => t[0] === "p" && wanted.has(t[1]))) return false;
  }
  if (typeof filter.since === "number" && ev.created_at < filter.since) return false;
  if (typeof filter.until === "number" && ev.created_at > filter.until) return false;
  return true;
}

interface MockRelay {
  url: string;
  published: VerifiedEvent[];
  close: () => Promise<void>;
}

function startMockRelay(seedEvents: VerifiedEvent[]): Promise<MockRelay> {
  return new Promise((resolve, reject) => {
    const stored: VerifiedEvent[] = [...seedEvents];
    const published: VerifiedEvent[] = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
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
            msg = JSON.parse(String(raw));
          } catch {
            return;
          }
          if (!Array.isArray(msg)) return;
          if (msg[0] === "REQ" && typeof msg[1] === "string") {
            const subId = msg[1];
            const filters = msg
              .slice(2)
              .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"));
            const sent = new Set<string>();
            for (const filter of filters) {
              const limit = typeof filter.limit === "number" ? filter.limit : 100;
              let count = 0;
              for (const ev of stored) {
                if (count >= limit) break;
                if (sent.has(ev.id)) continue;
                if (matchesFilter(ev, filter)) {
                  sent.add(ev.id);
                  count++;
                  ws.send(JSON.stringify(["EVENT", subId, ev]));
                }
              }
            }
            ws.send(JSON.stringify(["EOSE", subId]));
          } else if (msg[0] === "EVENT" && msg[1] && typeof msg[1] === "object") {
            const ev = msg[1] as VerifiedEvent;
            published.push(ev);
            if (!stored.some((item) => item.id === ev.id)) {
              stored.unshift(ev);
            }
            ws.send(JSON.stringify(["OK", ev.id, true, ""]));
          }
        });
      });
      resolve({
        url: `ws://127.0.0.1:${addr.port}`,
        published,
        close: () => new Promise<void>((res) => wss.close(() => res())),
      });
    });
  });
}

test.describe("iris-graph feed profile hovercards", () => {
  let server: http.Server;
  let baseUrl = "";
  let relay: MockRelay;

  const viewerSk = new Uint8Array(32).fill(31);
  const viewerPk = getPublicKey(viewerSk);
  const viewerNpub = nip19.npubEncode(viewerPk);
  const viewerNsec = nip19.nsecEncode(viewerSk);

  const friendSk = new Uint8Array(32).fill(32);
  const friendPk = getPublicKey(friendSk);
  const friendNpub = nip19.npubEncode(friendPk);

  const aliceSk = new Uint8Array(32).fill(33);
  const alicePk = getPublicKey(aliceSk);
  const aliceNpub = nip19.npubEncode(alicePk);

  const bobSk = new Uint8Array(32).fill(34);
  const bobPk = getPublicKey(bobSk);
  const bobNpub = nip19.npubEncode(bobPk);

  const nowSec = Math.floor(Date.now() / 1000) - 90;

  const viewerProfile = finalizeEvent(
    {
      kind: 0,
      created_at: nowSec - 500,
      tags: [],
      content: JSON.stringify({ name: "Viewer Self", about: "Signed in test viewer" }),
    },
    viewerSk
  );
  const viewerFollows = finalizeEvent(
    {
      kind: 3,
      created_at: nowSec - 400,
      tags: [["p", friendPk]],
      content: "",
    },
    viewerSk
  );
  const friendProfile = finalizeEvent(
    {
      kind: 0,
      created_at: nowSec - 350,
      tags: [],
      content: JSON.stringify({ name: "Clara Friend", about: "Mutual bridge curator" }),
    },
    friendSk
  );
  const friendFollows = finalizeEvent(
    {
      kind: 3,
      created_at: nowSec - 300,
      tags: [
        ["p", alicePk],
        ["p", bobPk],
      ],
      content: "",
    },
    friendSk
  );
  const aliceProfile = finalizeEvent(
    {
      kind: 0,
      created_at: nowSec - 250,
      tags: [],
      content: JSON.stringify({
        name: "Alice Graph",
        about: "Building local-first Nostr tools and graph explorers.",
      }),
    },
    aliceSk
  );
  const aliceFollows = finalizeEvent(
    {
      kind: 3,
      created_at: nowSec - 240,
      tags: [
        ["p", viewerPk],
        ["p", bobPk],
      ],
      content: "",
    },
    aliceSk
  );
  const bobProfile = finalizeEvent(
    {
      kind: 0,
      created_at: nowSec - 220,
      tags: [],
      content: JSON.stringify({
        name: "Bob Quoted",
        about: "Exploring web of trust bridges and decentralized relays.",
      }),
    },
    bobSk
  );
  const bobQuotedNote = finalizeEvent(
    {
      kind: 1,
      created_at: nowSec - 180,
      tags: [],
      content: "Original quoted post about social graph neighborhoods.",
    },
    bobSk
  );
  const bobQuotedNevent = nip19.neventEncode({ id: bobQuotedNote.id, author: bobPk });
  const alicePost = finalizeEvent(
    {
      kind: 1,
      created_at: nowSec - 60,
      tags: [
        ["p", bobPk],
        ["q", bobQuotedNote.id],
      ],
      content: `Shipping feed profile hovercards with nostr:${bobNpub}\n\nnostr:${bobQuotedNevent}`,
    },
    aliceSk
  );
  const bobReply = finalizeEvent(
    {
      kind: 1,
      created_at: nowSec - 30,
      tags: [
        ["e", alicePost.id, "", "root"],
        ["p", alicePk],
      ],
      content: "Hovercards in replies feel super crisp!",
    },
    bobSk
  );

  test.beforeAll(async () => {
    if (!fs.existsSync(path.join(DIST_DIR, "index.html"))) {
      execSync("pnpm run build", { cwd: path.resolve(__dirname, ".."), stdio: "inherit" });
    }
    relay = await startMockRelay([
      viewerProfile,
      viewerFollows,
      friendProfile,
      friendFollows,
      aliceProfile,
      aliceFollows,
      bobProfile,
      bobQuotedNote,
      alicePost,
      bobReply,
    ]);
    const started = await startDistServer(DIST_DIR);
    server = started.server;
    baseUrl = started.baseUrl;
  });

  test.afterAll(async () => {
    await relay?.close();
    await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
  });

  test("desktop feeds show interactive hovercards on authors, mentions, quotes, replies, and threads", async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.addInitScript(
      ({ relayUrl, viewerPk, viewerNpub, viewerNsec }) => {
        localStorage.setItem(
          "iris.graph.settings.v1",
          JSON.stringify({
            relays: [relayUrl],
            disabledRelays: [],
            enableP2P: false,
            liveEnabled: false,
            refreshProfiles: true,
            relayGraphUpdates: true,
            graphNodeLimit: 1000,
          })
        );
        localStorage.setItem(
          "iris.graph.accounts.v1",
          JSON.stringify([
            {
              pubkey: viewerPk,
              npub: viewerNpub,
              method: "nsec",
              nsec: viewerNsec,
              name: "Viewer Self",
              createdAt: Date.now(),
            },
          ])
        );
        localStorage.setItem("iris.graph.activeAccount.v1", viewerPk);
      },
      { relayUrl: relay.url, viewerPk, viewerNpub, viewerNsec }
    );

    // Hydrate Viewer's & Clara Friend's kind 3 into the graph first, then navigate in-app to Alice so
    // Viewer is the active graph root and "Followed by Clara Friend" + "Follows you" render.
    await page.goto(`${baseUrl}/${friendNpub}`, { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("topbar-viewing-as-toggle")).toHaveCount(0, { timeout: 20_000 });
    const aliceStripLink = page
      .locator(`[data-testid="profile-following-strip"] a[href*="${aliceNpub}"]`)
      .first();
    await expect(aliceStripLink).toBeVisible({ timeout: 20_000 });
    await aliceStripLink.click();

    const post = page.locator(`[data-testid="profile-post-item"][data-post-id="${alicePost.id}"]`);
    await expect(post).toBeVisible({ timeout: 20_000 });
    await expect(post.getByTestId("profile-post-author")).toContainText("Alice Graph", {
      timeout: 15_000,
    });
    await expect(post.getByTestId("note-inline-quote")).toContainText("Bob Quoted", {
      timeout: 15_000,
    });

    const hoverCard = page.getByTestId("profile-hover-card");

    // 1. Empty header space and actions button do NOT open a hovercard.
    const authorBox = (await post.getByTestId("profile-post-author").boundingBox())!;
    const actionsBox = (await post.getByTestId("note-actions-button").boundingBox())!;
    if (actionsBox.x - (authorBox.x + authorBox.width) > 20) {
      await page.mouse.move(
        authorBox.x + authorBox.width + 12,
        authorBox.y + authorBox.height / 2
      );
      await page.waitForTimeout(420);
      await expect(hoverCard).toHaveCount(0);
    }
    await post.getByTestId("note-actions-button").hover();
    await page.waitForTimeout(420);
    await expect(hoverCard).toHaveCount(0);

    // 2. Hovering post author opens viewport-bound interactive hovercard with bio, counts, mutuals, Follows you, and Follow.
    await post.getByTestId("profile-post-author").hover();
    await expect(hoverCard).toBeVisible({ timeout: 5_000 });
    await expect(hoverCard).toHaveAttribute("data-positioned", "true");
    await expect(hoverCard).toContainText("Alice Graph");
    await expect(hoverCard.getByTestId("profile-hover-about")).toContainText(
      "Building local-first Nostr tools and graph explorers."
    );
    await expect(hoverCard.getByTestId("profile-hover-counts")).toContainText("Following");
    await expect(hoverCard.getByTestId("profile-hover-followed-by")).toContainText(
      "Followed by Clara Friend"
    );
    await expect(hoverCard.getByTestId("profile-hover-follows-you")).toHaveText("Follows you");
    await expect(hoverCard.getByTestId("profile-hover-follow")).toHaveText("Follow");

    const box = await hoverCard.boundingBox();
    const vp = page.viewportSize()!;
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(vp.width);
    expect(box!.y + box!.height).toBeLessThanOrEqual(vp.height);

    if (SCREENSHOT_DIR) {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "hovercard-post-author.png") });
    }

    // 3. Moving into the hovercard keeps it open and allows toggling Follow -> Following -> Follow.
    await hoverCard.hover();
    await page.waitForTimeout(350);
    await expect(hoverCard).toBeVisible();
    await hoverCard.getByTestId("profile-hover-follow").click();
    await expect(hoverCard.getByTestId("profile-hover-follow")).toHaveText(/Following|Unfollow/);
    await expect
      .poll(() => relay.published.some((ev) => ev.kind === 3 && ev.tags.some((t) => t[0] === "p" && t[1] === alicePk)))
      .toBe(true);

    // Toggle back to unfollow.
    await hoverCard.getByTestId("profile-hover-follow").click();
    await expect(hoverCard.getByTestId("profile-hover-follow")).toHaveText("Follow");

    // 4. Escape dismisses only the hovercard and keeps the profile card open.
    await page.keyboard.press("Escape");
    await expect(hoverCard).toHaveCount(0);
    await expect(post).toBeVisible();

    // 5. Hovering an inline @mention opens the mentioned user's hovercard.
    const mention = post.getByTestId("note-mention-link").first();
    await expect(mention).toContainText("Bob Quoted");
    await mention.hover();
    await expect(hoverCard).toBeVisible({ timeout: 5_000 });
    await expect(hoverCard).toContainText("Bob Quoted");
    await expect(hoverCard.getByTestId("profile-hover-about")).toContainText(
      "Exploring web of trust bridges and decentralized relays."
    );

    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "hovercard-mention.png") });
    }

    // Clicking the hovercard profile link closes the hovercard and navigates to Bob's profile.
    await hoverCard.getByTestId("profile-hover-link").click();
    await expect(hoverCard).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(bobNpub));

    // Navigate back to Alice's profile to test quoted post author, inline reply author, and thread card.
    await page.locator('[data-card-active="true"] [data-testid="card-back-btn"]').click();
    await expect(post).toBeVisible({ timeout: 10_000 });

    // 6. Hovering inline quote author opens Bob's hovercard.
    await post.getByTestId("inline-quote-author").hover();
    await expect(hoverCard).toBeVisible({ timeout: 5_000 });
    await expect(hoverCard).toContainText("Bob Quoted");
    await page.keyboard.press("Escape");
    await expect(hoverCard).toHaveCount(0);

    // 7. Opening NoteActionsMenu suppresses hovercard while menu is open.
    await post.getByTestId("note-actions-button").click();
    await expect(page.getByTestId("note-actions-menu")).toBeVisible();
    await post.getByTestId("profile-post-author").hover({ force: true });
    await page.waitForTimeout(420);
    await expect(hoverCard).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("note-actions-menu")).toHaveCount(0);

    // 8. Expanding inline replies -> hovering reply author opens Bob's hovercard.
    await post.getByTestId("note-reply-button").click();
    const replyAuthor = post.getByTestId("post-reply-author").first();
    await expect(replyAuthor).toBeVisible({ timeout: 10_000 });
    await replyAuthor.hover();
    await expect(hoverCard).toBeVisible({ timeout: 5_000 });
    await expect(hoverCard).toContainText("Bob Quoted");
    await page.keyboard.press("Escape");
    await expect(hoverCard).toHaveCount(0);

    // 9. Opening thread view -> hovering thread reply author opens Bob's hovercard.
    await post.locator('a[href*="/nevent1"], a[href*="/note1"]').first().click();
    const threadReplyAuthor = page.getByTestId("thread-reply-item-author").first();
    await expect(threadReplyAuthor).toBeVisible({ timeout: 10_000 });
    await threadReplyAuthor.hover();
    await expect(hoverCard).toBeVisible({ timeout: 5_000 });
    await expect(hoverCard).toContainText("Bob Quoted");

    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "hovercard-thread.png") });
    }

    await context.close();
    expect(pageErrors).toEqual([]);
  });

  test("touch / coarse-pointer viewports do not open hovercards", async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.addInitScript((relayUrl) => {
      localStorage.setItem(
        "iris.graph.settings.v1",
        JSON.stringify({
          relays: [relayUrl],
          disabledRelays: [],
          enableP2P: false,
          liveEnabled: false,
          refreshProfiles: true,
        })
      );
    }, relay.url);

    await page.goto(`${baseUrl}/${aliceNpub}`, { waitUntil: "domcontentloaded" });
    const post = page.locator(`[data-testid="profile-post-item"][data-post-id="${alicePost.id}"]`);
    await expect(post).toBeVisible({ timeout: 20_000 });

    await post.getByTestId("profile-post-author").hover();
    await page.waitForTimeout(450);
    await expect(page.getByTestId("profile-hover-card")).toHaveCount(0);

    await context.close();
    expect(pageErrors).toEqual([]);
  });
});
