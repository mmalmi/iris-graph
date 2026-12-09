import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import * as nip19 from "nostr-tools/nip19";
import { finalizeEvent, getPublicKey, verifyEvent, type VerifiedEvent } from "nostr-tools/pure";
import { test, expect } from "@playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, "..", "dist");
const SCREENSHOT_DIR = process.env.IRIS_GRAPH_MENU_SCREENSHOT_DIR || "";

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

interface MockRelay {
  url: string;
  published: VerifiedEvent[];
  close: () => Promise<void>;
}

function matchesFilter(ev: VerifiedEvent, filter: Record<string, unknown>): boolean {
  if (Array.isArray(filter.ids) && !filter.ids.includes(ev.id)) return false;
  if (Array.isArray(filter.kinds) && !filter.kinds.includes(ev.kind)) return false;
  if (Array.isArray(filter.authors) && !filter.authors.includes(ev.pubkey)) return false;
  if (Array.isArray(filter["#e"])) {
    const wanted = new Set(filter["#e"] as string[]);
    const hasMatch = ev.tags.some((t) => t[0] === "e" && wanted.has(t[1]));
    if (!hasMatch) return false;
  }
  if (Array.isArray(filter["#p"])) {
    const wanted = new Set(filter["#p"] as string[]);
    const hasMatch = ev.tags.some((t) => t[0] === "p" && wanted.has(t[1]));
    if (!hasMatch) return false;
  }
  if (typeof filter.since === "number" && ev.created_at < filter.since) return false;
  if (typeof filter.until === "number" && ev.created_at > filter.until) return false;
  return true;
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
            const filters = msg.slice(2).filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"));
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

test.describe("iris-graph post actions menu & NIP-56 reporting", () => {
  let server: http.Server;
  let baseUrl: string;
  let relay: MockRelay;

  const viewerSk = new Uint8Array(32).fill(7);
  const viewerPk = getPublicKey(viewerSk);
  const viewerNpub = nip19.npubEncode(viewerPk);
  const viewerNsec = nip19.nsecEncode(viewerSk);

  const authorSk = new Uint8Array(32).fill(9);
  const authorPk = getPublicKey(authorSk);
  const authorNpub = nip19.npubEncode(authorPk);

  const replierSk = new Uint8Array(32).fill(11);
  const replierPk = getPublicKey(replierSk);

  const nowSec = Math.floor(Date.now() / 1000) - 60;
  const authorProfile = finalizeEvent(
    {
      kind: 0,
      created_at: nowSec - 10,
      tags: [],
      content: JSON.stringify({ name: "Mira Author", about: "Graph fixture author" }),
    },
    authorSk
  );
  const replierProfile = finalizeEvent(
    {
      kind: 0,
      created_at: nowSec - 10,
      tags: [],
      content: JSON.stringify({ name: "Soren Reply" }),
    },
    replierSk
  );
  const mainPost = finalizeEvent(
    {
      kind: 1,
      created_at: nowSec,
      tags: [],
      content: "Fixture galaxy post for dropdown actions and reporting.",
    },
    authorSk
  );
  const replyPost = finalizeEvent(
    {
      kind: 1,
      created_at: nowSec + 5,
      tags: [
        ["e", mainPost.id, "", "root"],
        ["p", authorPk],
      ],
      content: "Fixture reply inside thread view.",
    },
    replierSk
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
    relay = await startMockRelay([authorProfile, replierProfile, mainPost, replyPost]);
  });

  test.afterAll(async () => {
    await relay?.close();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  test("profile post menu moves Open in Iris into dropdown, shows raw data, rebroadcasts, and publishes NIP-56 report + mute", async ({
    browser,
  }) => {
    relay.published.length = 0;

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const relayUrl = relay.url;
    await page.addInitScript(
      ({ relayUrl: rUrl, pubkey, npub, nsec }) => {
        localStorage.setItem(
          "iris.graph.settings.v1",
          JSON.stringify({
            relays: [rUrl],
            disabledRelays: [],
            enableP2P: false,
            liveEnabled: false,
            graphNodeLimit: 1000,
          })
        );
        localStorage.setItem(
          "iris.graph.accounts.v1",
          JSON.stringify([
            {
              pubkey,
              npub,
              method: "nsec",
              nsec,
              name: "Test Viewer",
              createdAt: Date.now(),
            },
          ])
        );
        localStorage.setItem("iris.graph.activeAccount.v1", pubkey);
      },
      { relayUrl, pubkey: viewerPk, npub: viewerNpub, nsec: viewerNsec }
    );

    await page.goto(`${baseUrl}/${authorNpub}`, { waitUntil: "domcontentloaded" });

    const postCard = page.getByTestId("profile-post-item").filter({ hasText: mainPost.content });
    await expect(postCard).toBeVisible({ timeout: 20_000 });

    // Inline "Open post on social.iris.to" link has been moved into the actions dropdown.
    await expect(postCard.locator('a[title="Open post on social.iris.to"]')).toHaveCount(0);

    // Open dropdown without navigating into the thread.
    await postCard.getByTestId("note-actions-button").click();
    const menu = page.getByTestId("note-actions-menu");
    await expect(menu).toBeVisible();
    expect(page.url()).toContain(authorNpub);

    const expectedNoteId = nip19.noteEncode(mainPost.id);
    await expect(menu.getByTestId("note-actions-open-iris")).toHaveAttribute(
      "href",
      `https://social.iris.to/${expectedNoteId}`
    );
    await expect(menu.getByTestId("note-actions-toggle-follow")).toContainText("Follow @Mira Author");
    await expect(menu.getByTestId("note-actions-toggle-mute")).toContainText("Mute @Mira Author");
    await expect(menu.getByTestId("note-actions-report")).toHaveText("Report post");

    if (SCREENSHOT_DIR) {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "iris-graph-profile-menu.png") });
    }

    // Copy link
    await menu.getByTestId("note-actions-copy-link").click();
    await expect(menu).toHaveCount(0);
    const copiedLink = await page.evaluate(() => navigator.clipboard.readText());
    expect(copiedLink).toBe(`${baseUrl}/${expectedNoteId}`);

    // Copy Event ID
    await postCard.getByTestId("note-actions-button").click();
    await page.getByTestId("note-actions-copy-event-id").click();
    const copiedEventId = await page.evaluate(() => navigator.clipboard.readText());
    expect(copiedEventId).toBe(expectedNoteId);

    // Rebroadcast publishes original signed event to active relay.
    await postCard.getByTestId("note-actions-button").click();
    await page.getByTestId("note-actions-rebroadcast").click();
    await expect
      .poll(() => relay.published.some((ev) => ev.id === mainPost.id && ev.kind === 1))
      .toBe(true);

    // Show raw data modal renders exact JSON, copies JSON, and closes cleanly on Escape.
    await postCard.getByTestId("note-actions-button").click();
    await page.getByTestId("note-actions-show-raw").click();
    const rawSheet = page.getByTestId("note-raw-data-sheet");
    await expect(rawSheet).toBeVisible();
    await expect(rawSheet).toContainText(mainPost.id);
    await expect(rawSheet).toContainText(mainPost.sig);
    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "iris-graph-raw-data.png") });
    }
    await rawSheet.getByTestId("note-raw-data-copy").click();
    const copiedRaw = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
    expect(copiedRaw.id).toBe(mainPost.id);
    expect(copiedRaw.sig).toBe(mainPost.sig);
    await page.keyboard.press("Escape");
    await expect(rawSheet).toHaveCount(0);
    await expect(postCard).toBeVisible();

    // Mute confirmation dialog cancels cleanly without publishing kind 10000.
    await postCard.getByTestId("note-actions-button").click();
    await page.getByTestId("note-actions-toggle-mute").click();
    const muteConfirm = page.getByTestId("note-mute-confirm");
    await expect(muteConfirm).toBeVisible();
    await muteConfirm.getByRole("button", { name: "Cancel" }).click();
    await expect(muteConfirm).toHaveCount(0);
    expect(relay.published.some((ev) => ev.kind === 10000)).toBe(false);

    // Report post publishes verified NIP-56 kind 1984 event + optional kind 10000 mute.
    await postCard.getByTestId("note-actions-button").click();
    await page.getByTestId("note-actions-report").click();
    const reportDialog = page.getByTestId("report-post-dialog");
    await expect(reportDialog).toBeVisible();
    await expect(
      reportDialog.getByText("Reports are public and signed with your profile’s key.")
    ).toBeVisible();
    await reportDialog.getByTestId("report-reason-select").selectOption("impersonation");
    await reportDialog.getByTestId("report-details-input").fill("Impersonation test details");
    await reportDialog.getByTestId("report-also-mute").check();
    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "iris-graph-report-dialog.png") });
    }
    await reportDialog.getByTestId("report-submit-btn").click();
    await expect(reportDialog.getByRole("status")).toContainText("Report published");

    await expect
      .poll(() => relay.published.find((ev) => ev.kind === 1984) ?? null)
      .not.toBeNull();
    const reportEvent = relay.published.find((ev) => ev.kind === 1984)!;
    expect(reportEvent.pubkey).toBe(viewerPk);
    expect(reportEvent.tags).toEqual([
      ["e", mainPost.id, "impersonation"],
      ["p", authorPk],
    ]);
    expect(reportEvent.content).toBe("Impersonation test details");
    expect(verifyEvent(reportEvent)).toBe(true);

    await expect
      .poll(() => relay.published.find((ev) => ev.kind === 10000) ?? null)
      .not.toBeNull();
    const muteEvent = relay.published.find((ev) => ev.kind === 10000)!;
    expect(muteEvent.pubkey).toBe(viewerPk);
    expect(muteEvent.tags).toContainEqual(["p", authorPk]);
    expect(verifyEvent(muteEvent)).toBe(true);

    await reportDialog.getByRole("button", { name: "Done" }).click();
    await expect(reportDialog).toHaveCount(0);

    // Reopening menu reflects updated Unmute state.
    await postCard.getByTestId("note-actions-button").click();
    await expect(page.getByTestId("note-actions-toggle-mute")).toContainText("Unmute @Mira Author");

    expect(pageErrors).toEqual([]);
    await context.close();
  });

  test("thread card notes use the dropdown menu and prompt sign-in when reporting signed out", async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const relayUrl = relay.url;
    await page.addInitScript(
      ({ relayUrl: rUrl }) => {
        localStorage.setItem(
          "iris.graph.settings.v1",
          JSON.stringify({
            relays: [rUrl],
            disabledRelays: [],
            enableP2P: false,
            liveEnabled: false,
            graphNodeLimit: 1000,
          })
        );
      },
      { relayUrl }
    );

    const replyBech32 = nip19.noteEncode(replyPost.id);
    const mainBech32 = nip19.noteEncode(mainPost.id);
    await page.goto(`${baseUrl}/${replyBech32}`, { waitUntil: "domcontentloaded" });

    const ancestorCard = page.getByTestId("thread-ancestor-item").filter({ hasText: mainPost.content });
    await expect(ancestorCard).toBeVisible({ timeout: 20_000 });
    await expect(ancestorCard.locator('a[title="Open post on social.iris.to"]')).toHaveCount(0);

    const mainCard = page.getByTestId("thread-main-note");
    await expect(mainCard).toBeVisible({ timeout: 20_000 });
    await expect(mainCard).toContainText(replyPost.content);
    await expect(mainCard.locator('a[title="Open post on social.iris.to"]')).toHaveCount(0);

    // Open dropdown on ancestor note while signed out.
    await ancestorCard.getByTestId("note-actions-button").click();
    const menu = page.getByTestId("note-actions-menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId("note-actions-open-iris")).toHaveAttribute(
      "href",
      `https://social.iris.to/${mainBech32}`
    );
    await expect(menu.getByTestId("note-actions-toggle-follow")).toHaveCount(0);
    await expect(menu.getByTestId("note-actions-toggle-mute")).toHaveCount(0);
    await expect(menu.getByTestId("note-actions-show-raw")).toBeVisible();
    await expect(menu.getByTestId("note-actions-report")).toHaveText("Report post");

    if (SCREENSHOT_DIR) {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "iris-graph-thread-menu.png") });
    }

    // Clicking Report post while signed out opens the Sign-in modal.
    await menu.getByTestId("note-actions-report").click();
    await expect(page.getByRole("dialog")).toContainText("Join the party");

    expect(pageErrors).toEqual([]);
    await context.close();
  });
});
