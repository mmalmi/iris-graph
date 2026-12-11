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

function startMockRelay(
  initialEvents: VerifiedEvent[]
): Promise<{
  url: string;
  publishedEvents: VerifiedEvent[];
  close: () => Promise<void>;
}> {
  const events = [...initialEvents];
  const publishedEvents: VerifiedEvent[] = [];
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
              for (const ev of events) {
                if (sent.has(ev.id)) continue;
                if (!matchesFilter(ev, f)) continue;
                sent.add(ev.id);
                ws.send(JSON.stringify(["EVENT", subId, ev]));
                count++;
                if (count >= limit) break;
              }
            }
            ws.send(JSON.stringify(["EOSE", subId]));
          } else if (msg[0] === "EVENT" && msg[1] && typeof msg[1] === "object") {
            const ev = msg[1] as VerifiedEvent;
            publishedEvents.push(ev);
            if (!events.some((existing) => existing.id === ev.id)) {
              events.push(ev);
            }
            ws.send(JSON.stringify(["OK", ev.id, true, ""]));
          }
        });
      });
      resolve({
        url: `ws://127.0.0.1:${addr.port}`,
        publishedEvents,
        close: () =>
          new Promise<void>((res) => {
            for (const client of wss.clients) {
              client.terminate();
            }
            wss.close(() => res());
          }),
      });
    });
  });
}

test.describe("NIP-88 Polls in iris-graph", () => {
  let server: http.Server;
  let baseUrl = "";
  let relay: {
    url: string;
    publishedEvents: VerifiedEvent[];
    close: () => Promise<void>;
  };

  const viewerSk = new Uint8Array(32).fill(71);
  const viewerPk = getPublicKey(viewerSk);
  const viewerNpub = nip19.npubEncode(viewerPk);
  const viewerNsec = nip19.nsecEncode(viewerSk);

  const authorSk = new Uint8Array(32).fill(72);
  const authorPk = getPublicKey(authorSk);
  const authorNpub = nip19.npubEncode(authorPk);

  const friendSk = new Uint8Array(32).fill(73);
  const friendPk = getPublicKey(friendSk);

  const mutedSk = new Uint8Array(32).fill(74);
  const mutedPk = getPublicKey(mutedSk);

  const strangerSk = new Uint8Array(32).fill(75);

  const nowSec = Math.floor(Date.now() / 1000) - 60;

  const authorProfile = finalizeEvent(
    {
      kind: 0,
      created_at: nowSec - 300,
      tags: [],
      content: JSON.stringify({ name: "Poll Author", about: "Asks good questions" }),
    },
    authorSk
  );

  const viewerContacts = finalizeEvent(
    {
      kind: 3,
      created_at: nowSec - 200,
      tags: [
        ["p", authorPk],
        ["p", friendPk],
        ["p", mutedPk],
      ],
      content: "",
    },
    viewerSk
  );

  const viewerMutes = finalizeEvent(
    {
      kind: 10000,
      created_at: nowSec - 190,
      tags: [["p", mutedPk]],
      content: "",
    },
    viewerSk
  );

  const pollEvent = finalizeEvent(
    {
      kind: 1068,
      created_at: nowSec - 100,
      tags: [
        ["option", "polls", "NIP-88 Polls"],
        ["option", "zaps", "Zaps"],
        ["option", "hashtree", "Hashtree"],
        ["polltype", "singlechoice"],
        ["endsAt", String(nowSec + 86_400)],
      ],
      content: "Which Nostr upgrade are you most excited about?",
    },
    authorSk
  );

  const friendVote = finalizeEvent(
    {
      kind: 1018,
      created_at: nowSec - 50,
      tags: [
        ["e", pollEvent.id],
        ["response", "polls"],
      ],
      content: "",
    },
    friendSk
  );

  const mutedVote = finalizeEvent(
    {
      kind: 1018,
      created_at: nowSec - 40,
      tags: [
        ["e", pollEvent.id],
        ["response", "zaps"],
      ],
      content: "",
    },
    mutedSk
  );

  const strangerVote = finalizeEvent(
    {
      kind: 1018,
      created_at: nowSec - 30,
      tags: [
        ["e", pollEvent.id],
        ["response", "zaps"],
      ],
      content: "",
    },
    strangerSk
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
      viewerMutes,
      pollEvent,
      friendVote,
      mutedVote,
      strangerVote,
    ]);
  });

  test.afterAll(async () => {
    await relay?.close();
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  test("renders NIP-88 poll, counts only social-graph non-muted votes, and publishes viewer vote", async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    try {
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
                name: "Poll Viewer",
                createdAt: Date.now(),
              },
            ])
          );
          localStorage.setItem("iris.graph.activeAccount.v1", pk);
        },
        { rUrl: relay.url, pk: viewerPk, npub: viewerNpub, nsec: viewerNsec }
      );

      await page.goto(`${baseUrl}/${authorNpub}`, { waitUntil: "domcontentloaded" });

      const activeCard = page.locator('[data-card-active="true"]');
      const pollBox = activeCard.getByTestId("note-poll");
      await expect(pollBox).toBeVisible({ timeout: 20_000 });
      await expect(activeCard).toContainText("Which Nostr upgrade are you most excited about?");
      await expect(pollBox).toContainText("NIP-88 Polls");
      await expect(pollBox).toContainText("Zaps");
      await expect(pollBox).toContainText("Hashtree");

      // Only friend's vote should be counted; stranger (outside graph) and muted user must be excluded.
      await expect(pollBox.locator(".iris-poll-meta")).toContainText("1 vote", {
        timeout: 15_000,
      });

      // Viewer votes for "Hashtree"
      await pollBox.locator('[data-poll-option-id="hashtree"]').click();

      await expect(pollBox.locator(".iris-poll-meta")).toContainText("2 votes", {
        timeout: 10_000,
      });
      await expect(pollBox.locator('[data-poll-option-id="hashtree"]')).toContainText("50%");
      await expect(pollBox.locator('[data-poll-option-id="polls"]')).toContainText("50%");
      await expect(pollBox.locator('[data-poll-option-id="zaps"]')).toContainText("0%");

      // Verify a signed kind 1018 vote event was published to the mock relay
      await expect
        .poll(
          () =>
            relay.publishedEvents.some(
              (ev) =>
                ev.kind === 1018 &&
                ev.pubkey === viewerPk &&
                ev.tags.some((t) => t[0] === "e" && t[1] === pollEvent.id) &&
                ev.tags.some((t) => t[0] === "response" && t[1] === "hashtree")
            ),
          { timeout: 10_000 }
        )
        .toBe(true);

      if (SCREENSHOT_DIR) {
        fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
        await pollBox.scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SCREENSHOT_DIR, "iris-graph-poll-voted.png") });
      }

      // Open thread view by clicking the poll question text outside data-note-no-thread-nav
      await activeCard.getByText("Which Nostr upgrade are you most excited about?").click();
      const threadCard = page.locator('[data-card-active="true"] [data-testid="thread-main-note"]');
      await expect(threadCard).toBeVisible({ timeout: 10_000 });
      await expect(threadCard.getByTestId("note-poll")).toBeVisible();
      await expect(threadCard.getByTestId("note-poll").locator(".iris-poll-meta")).toContainText(
        "2 votes"
      );

      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
