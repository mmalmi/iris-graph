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
const DIST_DIR = process.env.IRIS_GRAPH_DIST_DIR || path.resolve(__dirname, "..", "dist");
const SAMPLE_WEBM = Buffer.from(
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAALsEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggE0TbuMU6uEHFO7a1OsggLW7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjMuMTYuMTAwV0GNTGF2ZjYzLjE2LjEwMESJiECfQAAAAAAAFlSua9euAQAAAAAAAE7XgQFzxYhYxX2s58Z2TZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAvrwgDgkLCBQLqBJJqBAlWwhFW5gQFV7oEA7AEAAAAAAAACAAASVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjMuMTYuMTAwc3PWY8CLY8WIWMV9rOfGdk1nyKFFo4dFTkNPREVSRIeUTGF2YzYzLjI0LjEwMCBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAyLjAwMDAwMDAwMAAfQ7Z1QRvngQCjv4EAAIBQAwCdASpAACQAAEcIhYWIhYSIAgICdaoD+AIHCNVnmY830gD+/p1r//Rxv0cb9HG/9HG/+IZ6PUxgAKOWgQDIANEBAAEQEAAYABhYL/QACIwAAKOWgQGQANEBAAEQEAAYABhYL/QACIwAAKOWgQJYANEBAAEQEAAYABhYL/QACIwAAKOWgQMgANEBAAEQEAAYABhYL/QACIwAAKOWgQPoANEBAAEQEAAYABhYL/QACIwAAKOWgQSwANEBAAEQEAAYABhYL/QACIwAAKOVgQV4ALEBAAEQEBRgAGFgv9AAIjAAo5aBBkAA0QEAARAQABgAGFgv9AAIjAAAo5aBBwgA0QEAARAQABgAGFgv9AAIjAAAHFO7a5G7j7OBALeK94EB8YIBtfCBAw==",
  "base64"
);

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
  if (typeof filter.since === "number" && ev.created_at < filter.since) return false;
  if (typeof filter.until === "number" && ev.created_at > filter.until) return false;
  return true;
}

function startMockRelay(seedEvents: VerifiedEvent[]): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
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
        close: () => new Promise<void>((res) => wss.close(() => res())),
      });
    });
  });
}

test.describe("Viewport video autoplay in iris-graph", () => {
  let server: http.Server;
  let baseUrl = "";
  let relay: { url: string; close: () => Promise<void> };

  const authorSk = new Uint8Array(32).fill(71);
  const authorPk = getPublicKey(authorSk);
  const authorNpub = nip19.npubEncode(authorPk);

  const viewerSk = new Uint8Array(32).fill(72);
  const viewerPk = getPublicKey(viewerSk);
  const viewerNpub = nip19.npubEncode(viewerPk);
  const viewerNsec = nip19.nsecEncode(viewerSk);

  const nowSec = Math.floor(Date.now() / 1000) - 60;
  const videoUrlA = "https://cdn.example.test/clip-a.webm";
  const videoUrlB = "https://cdn.example.test/clip-b.webm";

  const authorProfile = finalizeEvent(
    {
      kind: 0,
      created_at: nowSec - 500,
      tags: [],
      content: JSON.stringify({ name: "Video Author", about: "Posting clips" }),
    },
    authorSk
  );
  const viewerContacts = finalizeEvent(
    {
      kind: 3,
      created_at: nowSec - 400,
      tags: [["p", authorPk]],
      content: "",
    },
    viewerSk
  );
  const videoPostA = finalizeEvent(
    {
      kind: 1,
      created_at: nowSec - 10,
      tags: [["imeta", `url ${videoUrlA}`, "m video/webm"]],
      content: `First video clip ${videoUrlA}`,
    },
    authorSk
  );
  const spacerPosts = Array.from({ length: 6 }, (_, i) =>
    finalizeEvent(
      {
        kind: 1,
        created_at: nowSec - 20 - i * 10,
        tags: [],
        content: `Spacer note #${i + 1}: ` + "Long descriptive paragraph separating feed videos cleanly. ".repeat(5),
      },
      authorSk
    )
  );
  const videoPostB = finalizeEvent(
    {
      kind: 1,
      created_at: nowSec - 100,
      tags: [["imeta", `url ${videoUrlB}`, "m video/webm"]],
      content: `Second video clip ${videoUrlB}`,
    },
    authorSk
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
      authorProfile,
      viewerContacts,
      videoPostA,
      ...spacerPosts,
      videoPostB,
    ]);
  });

  test.afterAll(async () => {
    await relay?.close();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  test("starts/stops inline videos on card scroll, pauses behind MediaModal and inactive routes, and respects Settings toggle", async ({
    browser,
  }, testInfo) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.route("https://cdn.example.test/**", (route) =>
      route.fulfill({
        contentType: "video/webm",
        headers: { "Access-Control-Allow-Origin": "*", "Accept-Ranges": "bytes" },
        body: SAMPLE_WEBM,
      })
    );

    const relayUrl = relay.url;
    await page.addInitScript(
      ({ rUrl, pk, npub, nsec }) => {
        if (!localStorage.getItem("iris.graph.settings.v1")) {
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
        }
        localStorage.setItem(
          "iris.graph.accounts.v1",
          JSON.stringify([
            {
              pubkey: pk,
              npub,
              method: "nsec",
              nsec,
              name: "Video Viewer",
              createdAt: Date.now(),
            },
          ])
        );
        localStorage.setItem("iris.graph.activeAccount.v1", pk);
      },
      { rUrl: relayUrl, pk: viewerPk, npub: viewerNpub, nsec: viewerNsec }
    );

    await page.goto(`${baseUrl}/${authorNpub}`, { waitUntil: "domcontentloaded" });
    const activeCard = page.locator('[data-card-active="true"]');
    const videoA = activeCard.locator(`video[src="${videoUrlA}"]`);
    const videoB = activeCard.locator(`video[src="${videoUrlB}"]`);

    await expect(videoA).toBeVisible({ timeout: 15_000 });
    await expect(videoB).toHaveCount(1);

    // 1. Scroll videoA into the card viewport -> videoA plays muted & loops; off-screen videoB stays paused with preload=none.
    await videoA.scrollIntoViewIfNeeded();
    await expect
      .poll(() => videoA.evaluate((el: HTMLVideoElement) => !el.paused && el.muted && el.loop))
      .toBe(true);
    await expect
      .poll(() => videoB.evaluate((el: HTMLVideoElement) => el.paused && el.preload === "none"))
      .toBe(true);
    await page.screenshot({ path: testInfo.outputPath("01-video-a-playing.png") });

    // 2. Scroll down to videoB -> videoA pauses & drops preload to none; videoB plays muted.
    await videoB.scrollIntoViewIfNeeded();
    await expect
      .poll(() => videoA.evaluate((el: HTMLVideoElement) => el.paused && el.preload === "none"))
      .toBe(true);
    await expect
      .poll(() => videoB.evaluate((el: HTMLVideoElement) => !el.paused && el.muted))
      .toBe(true);

    // 3. Open MediaModal on videoB -> inline videoB pauses while modal video plays; closing resumes inline videoB.
    const expandB = videoB.locator("..").getByTestId("post-media-video-expand");
    await expandB.click();
    const modalVideo = page.getByTestId("media-modal-video");
    await expect(modalVideo).toBeVisible();
    await expect
      .poll(() => videoB.evaluate((el: HTMLVideoElement) => el.paused))
      .toBe(true);
    await expect
      .poll(() => modalVideo.evaluate((el: HTMLVideoElement) => !el.paused))
      .toBe(true);
    await page.screenshot({ path: testInfo.outputPath("02-video-modal.png") });

    await page.getByTestId("media-modal-close").click();
    await expect(page.getByTestId("media-modal")).toHaveCount(0);
    await expect
      .poll(() => videoB.evaluate((el: HTMLVideoElement) => !el.paused && el.muted))
      .toBe(true);

    // 4. Open videoPostB's thread (retaining ProfileCard behind it) -> retained ProfileCard video pauses, thread video plays.
    await activeCard.getByText("Second video clip").click();
    const threadCard = page.locator('[data-card-active="true"] [data-testid="thread-main-note"]');
    await expect(threadCard).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() =>
        page
          .locator(`[data-card-active="false"] video[src="${videoUrlB}"]`)
          .evaluate((el: HTMLVideoElement) => el.paused)
      )
      .toBe(true);
    const threadVideo = threadCard.locator(`video[src="${videoUrlB}"]`);
    await expect(threadVideo).toBeVisible();
    await expect
      .poll(() => threadVideo.evaluate((el: HTMLVideoElement) => !el.paused && el.muted))
      .toBe(true);

    // 5. Open Settings -> Graph & Display and disable Autoplay videos -> toggle persists and keeps inline video paused.
    await page.getByTestId("topbar-menu-btn").click();
    await page.getByTestId("menu-item-graph").click();
    const autoplayToggle = page.getByTestId("settings-autoplay-videos-toggle");
    await expect(autoplayToggle).toBeVisible();
    await expect(autoplayToggle).toBeChecked();
    await autoplayToggle.uncheck();
    await expect(autoplayToggle).not.toBeChecked();

    const stored = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("iris.graph.settings.v1") || "{}")
    );
    expect(stored.autoplayVideos).toBe(false);

    // Return to author profile: video stays idle with preload="none".
    await page.goto(`${baseUrl}/${authorNpub}`, { waitUntil: "domcontentloaded" });
    const idleVideoA = page.locator(`[data-card-active="true"] video[src="${videoUrlA}"]`);
    await expect(idleVideoA).toBeVisible({ timeout: 15_000 });
    await idleVideoA.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    expect(
      await idleVideoA.evaluate((el: HTMLVideoElement) => el.paused && el.preload === "none")
    ).toBe(true);

    await context.close();
    expect(pageErrors).toEqual([]);
  });
});
