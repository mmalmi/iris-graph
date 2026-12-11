import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { chromium } from '@playwright/test';
import { WebSocketServer } from 'ws';

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), '..');
const defaultDistDir = path.join(repoRoot, 'dist');
const defaultReportPath = path.join(os.tmpdir(), 'iris-graph-perf-gate-latest.json');

export const DEFAULT_PERF_BUDGETS = {
  // Release artifact size budgets
  maxTotalDistBytes: 14 * 1024 * 1024,
  maxTotalJsRawBytes: 3.0 * 1024 * 1024,
  maxTotalJsGzipBytes: 900 * 1024,
  maxEntryJsGzipBytes: 280 * 1024,
  maxTotalCssGzipBytes: 32 * 1024,

  // CPU / frame budgets (drag & idle)
  maxShadowBlurDrawsPerFrame: 0,
  maxDragLongTasks: 0,
  maxDragJsP95Ms: 6.0,
  maxIdleJsAvgMs: 1.5,
  minHardwareDragFps: 50,
  maxHardwareDragDtP95Ms: 22.0,
  maxBootLongTaskTotalMs: 260,

  // Memory & DOM budgets (100k graph + automatic communities + card open/close cycle)
  maxPeakJsHeapMB: 120,
  maxPostGcJsHeapMB: 90,
  maxLiveDomNodes: 800,
  maxDomLeakDelta: 500,

  // Bandwidth & relay hygiene budgets (offline local dist + local mock relay)
  maxHttpTransferBytes: 12 * 1024 * 1024,
  maxTotalWsReqs: 120,
  maxWsReqsDuringDrag: 0,
  maxUnproxiedExternalImageUrls: 0,
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.bin': 'application/octet-stream',
  '.wasm': 'application/wasm',
};

const ALLOWED_IMAGE_HOSTS = new Set(['imgproxy.iris.to', '127.0.0.1', 'localhost']);

export function parsePerfGateArgs(argv) {
  const args = [...argv].filter((arg, index) => !(arg === '--' && index === 0));
  let distDir = defaultDistDir;
  let reportPath = defaultReportPath;
  let sizeOnly = false;
  let help = false;

  while (args.length > 0) {
    const arg = args.shift();
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--') continue;
    if (arg === '--size-only') {
      sizeOnly = true;
      continue;
    }
    if (arg === '--dist') {
      const val = args.shift();
      if (!val || val.startsWith('--')) throw new Error('Missing value for --dist');
      distDir = path.resolve(val);
      continue;
    }
    if (arg === '--report') {
      const val = args.shift();
      if (!val || val.startsWith('--')) throw new Error('Missing value for --report');
      reportPath = path.resolve(val);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return { help, distDir, reportPath, sizeOnly };
}

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

export function auditDistBudgets(distDir) {
  if (!existsSync(path.join(distDir, 'index.html'))) {
    throw new Error(`Missing built dist/index.html at ${distDir}; run pnpm run build first`);
  }
  const files = walkFiles(distDir);
  let totalDistBytes = 0;
  let totalJsRawBytes = 0;
  let totalJsGzipBytes = 0;
  let entryJsGzipBytes = 0;
  let totalCssGzipBytes = 0;
  let fileCount = 0;

  for (const file of files) {
    const size = statSync(file).size;
    totalDistBytes += size;
    fileCount++;
    const rel = path.relative(distDir, file);
    if (file.endsWith('.js')) {
      const gz = gzipSync(readFileSync(file)).length;
      totalJsRawBytes += size;
      totalJsGzipBytes += gz;
      if (/^assets\/index-[^/]+\.js$/.test(rel) && gz > entryJsGzipBytes) {
        entryJsGzipBytes = gz;
      }
    } else if (file.endsWith('.css')) {
      totalCssGzipBytes += gzipSync(readFileSync(file)).length;
    }
  }

  return {
    fileCount,
    totalDistBytes,
    totalJsRawBytes,
    totalJsGzipBytes,
    entryJsGzipBytes,
    totalCssGzipBytes,
  };
}

export function isSoftwareWebGLRenderer(rendererName) {
  const lower = String(rendererName || '').toLowerCase();
  return (
    !lower ||
    lower === 'unknown' ||
    lower.includes('swiftshader') ||
    lower.includes('llvmpipe') ||
    lower.includes('software') ||
    lower.includes('mesa offscreen')
  );
}

export function evaluatePerfReport(report, budgets = DEFAULT_PERF_BUDGETS) {
  const failures = [];
  const checkMax = (label, actual, max, unit = '') => {
    if (typeof actual !== 'number' || Number.isNaN(actual)) {
      failures.push(`${label}: missing numeric metric`);
    } else if (actual > max) {
      failures.push(`${label}: ${actual}${unit} exceeded budget ${max}${unit}`);
    }
  };
  const checkMin = (label, actual, min, unit = '') => {
    if (typeof actual !== 'number' || Number.isNaN(actual)) {
      failures.push(`${label}: missing numeric metric`);
    } else if (actual < min) {
      failures.push(`${label}: ${actual}${unit} fell below budget ${min}${unit}`);
    }
  };

  const d = report.dist;
  checkMax('dist.totalDistBytes', d.totalDistBytes, budgets.maxTotalDistBytes, 'B');
  checkMax('dist.totalJsRawBytes', d.totalJsRawBytes, budgets.maxTotalJsRawBytes, 'B');
  checkMax('dist.totalJsGzipBytes', d.totalJsGzipBytes, budgets.maxTotalJsGzipBytes, 'B');
  checkMax('dist.entryJsGzipBytes', d.entryJsGzipBytes, budgets.maxEntryJsGzipBytes, 'B');
  checkMax('dist.totalCssGzipBytes', d.totalCssGzipBytes, budgets.maxTotalCssGzipBytes, 'B');

  if (!report.runtime) {
    return { ok: failures.length === 0, failures };
  }

  const r = report.runtime;
  const hardwareGl = !isSoftwareWebGLRenderer(r.glRenderer);

  checkMax('boot.communityRuns', r.boot.communityRuns, 1);
  checkMax('boot.longTaskTotalMs', r.boot.longTaskTotalMs, budgets.maxBootLongTaskTotalMs, 'ms');
  checkMax('idle.jsAvgMs', r.idle.jsAvgMs, budgets.maxIdleJsAvgMs, 'ms');
  checkMax('idle.shadowBlurPerFrame', r.idle.shadowBlurPerFrame, budgets.maxShadowBlurDrawsPerFrame);

  for (const [name, sc] of Object.entries(r.drags)) {
    checkMax(`drag.${name}.shadowBlurPerFrame`, sc.shadowBlurPerFrame, budgets.maxShadowBlurDrawsPerFrame);
    checkMax(`drag.${name}.longTasks`, sc.longTasks.length, budgets.maxDragLongTasks);
    checkMax(`drag.${name}.jsP95Ms`, sc.jsP95Ms, budgets.maxDragJsP95Ms, 'ms');
    checkMax(`drag.${name}.wsReqs`, sc.wsReqs, budgets.maxWsReqsDuringDrag);
    if (hardwareGl) {
      checkMin(`drag.${name}.fps`, sc.fps, budgets.minHardwareDragFps, 'fps');
      checkMax(`drag.${name}.dtP95Ms`, sc.dtP95Ms, budgets.maxHardwareDragDtP95Ms, 'ms');
    }
  }

  checkMax('memory.peakJsHeapMB', r.memory.peakJsHeapMB, budgets.maxPeakJsHeapMB, 'MB');
  checkMax('memory.postGcJsHeapMB', r.memory.postGcJsHeapMB, budgets.maxPostGcJsHeapMB, 'MB');
  checkMax('memory.liveDomNodes', r.memory.liveDomNodes, budgets.maxLiveDomNodes);
  checkMax('memory.domLeakDelta', r.memory.domLeakDelta, budgets.maxDomLeakDelta);

  checkMax('bandwidth.httpTransferBytes', r.bandwidth.httpTransferBytes, budgets.maxHttpTransferBytes, 'B');
  checkMax('bandwidth.totalWsReqs', r.bandwidth.totalWsReqs, budgets.maxTotalWsReqs);
  checkMax(
    'bandwidth.unproxiedExternalImageUrls',
    r.bandwidth.unproxiedExternalImageUrls.length,
    budgets.maxUnproxiedExternalImageUrls,
  );

  return { ok: failures.length === 0, failures };
}

export function resolveChromiumExecutable(env = process.env) {
  const explicit = env.PERF_GATE_CHROME_BIN?.trim();
  if (explicit && existsSync(explicit)) return explicit;

  try {
    const pwDefault = chromium.executablePath();
    if (pwDefault && existsSync(pwDefault)) return pwDefault;
  } catch {
    // fall through to cached binaries
  }

  const cacheRoots = [
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ];
  for (const root of cacheRoots) {
    if (!existsSync(root)) continue;
    const dirs = readdirSync(root).sort().reverse();
    for (const d of dirs) {
      if (!d.startsWith('chromium-')) continue;
      const candidates = [
        path.join(root, d, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(root, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        path.join(root, d, 'chrome-linux', 'chrome'),
      ];
      for (const c of candidates) {
        if (existsSync(c)) return c;
      }
    }
    for (const d of dirs) {
      if (!d.startsWith('chromium_headless_shell-')) continue;
      const candidates = [
        path.join(root, d, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
        path.join(root, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
      ];
      for (const c of candidates) {
        if (existsSync(c)) return c;
      }
    }
  }

  const systemCandidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  for (const c of systemCandidates) {
    if (existsSync(c)) return c;
  }
  return undefined;
}

function startStaticServer(dir) {
  let bytesServed = 0;
  let requestsServed = 0;
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      let filePath = path.join(dir, urlPath === '/' ? 'index.html' : urlPath);
      if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
        filePath = path.join(dir, 'index.html');
      }
      const ext = path.extname(filePath);
      const buf = readFileSync(filePath);
      bytesServed += buf.length;
      requestsServed++;
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': String(buf.length),
      });
      res.end(buf);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        getStats: () => ({ bytesServed, requestsServed }),
      });
    });
  });
}

function startMockRelay() {
  let totalReqs = 0;
  let totalBytesIn = 0;
  let totalBytesOut = 0;
  let windowReqs = 0;

  return new Promise((resolve) => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        totalBytesIn += Buffer.byteLength(text, 'utf8');
        try {
          const frame = JSON.parse(text);
          if (Array.isArray(frame) && frame[0] === 'REQ' && typeof frame[1] === 'string') {
            totalReqs++;
            windowReqs++;
            const reply = JSON.stringify(['EOSE', frame[1]]);
            totalBytesOut += Buffer.byteLength(reply, 'utf8');
            ws.send(reply);
          }
        } catch {
          // ignore malformed frames
        }
      });
    });
    wss.on('listening', () => {
      const addr = wss.address();
      resolve({
        wss,
        url: `ws://127.0.0.1:${addr.port}`,
        resetWindow: () => {
          windowReqs = 0;
        },
        getWindowReqs: () => windowReqs,
        getStats: () => ({ totalReqs, totalBytesIn, totalBytesOut }),
      });
    });
  });
}

async function continuousDrag(page, durationMs, cx = 720, cy = 450, radius = 110) {
  await page.mouse.move(cx + radius, cy);
  await page.mouse.down();
  const t0 = Date.now();
  let step = 0;
  while (Date.now() - t0 < durationMs) {
    step++;
    const angle = (step * 0.14) % (Math.PI * 2);
    await page.mouse.move(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius);
    await page.waitForTimeout(16);
  }
  await page.mouse.up();
}

async function readMemoryMetrics(cdp, collectGc = false) {
  if (collectGc) {
    try {
      await cdp.send('HeapProfiler.collectGarbage');
    } catch {
      // ignore if unsupported
    }
  }
  const { metrics } = await cdp.send('Performance.getMetrics');
  const map = new Map(metrics.map((m) => [m.name, m.value]));
  return {
    jsHeapUsedMB: +(((map.get('JSHeapUsedSize') ?? 0) / (1024 * 1024))).toFixed(1),
    domNodes: Math.round(map.get('Nodes') ?? 0),
  };
}

async function runBrowserAudit(distDir) {
  const staticSrv = await startStaticServer(distDir);
  const mockRelay = await startMockRelay();
  const executablePath = resolveChromiumExecutable();

  const launchArgs = [
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
  ];
  if (process.platform === 'darwin') {
    launchArgs.push('--use-gl=angle', '--use-angle=metal');
  }

  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: launchArgs,
  });

  const unproxiedExternalImageUrls = new Set();

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');

    // Enforce offline determinism & audit third-party image privacy/bandwidth hygiene
    await page.route('**/*', (route) => {
      const req = route.request();
      const rawUrl = req.url();
      if (rawUrl.startsWith(staticSrv.url) || rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) {
        return route.continue();
      }
      try {
        const parsed = new URL(rawUrl);
        if (req.resourceType() === 'image' && !ALLOWED_IMAGE_HOSTS.has(parsed.hostname)) {
          unproxiedExternalImageUrls.add(rawUrl);
        }
      } catch {
        // ignore invalid URLs
      }
      return route.abort();
    });

    await page.addInitScript((relayUrl) => {
      try {
        localStorage.setItem(
          'iris.graph.settings.v1',
          JSON.stringify({
            relays: [relayUrl],
            disabledRelays: [],
            enableP2P: false,
            refreshProfiles: false,
            relayGraphUpdates: false,
            graphLabelMode: 'topics',
            liveEnabled: true,
          }),
        );
      } catch {
        // ignore
      }

      // A settled graph is the first usable map. Measure it independently of
      // topic fetches, and catch accidental re-clustering on camera changes.
      const layout = window.__layoutPerf = { settledMs: 0, communityRuns: 0 };
      window.Worker = class extends Worker {
        constructor(...args) {
          super(...args);
          this.addEventListener('message', ({ data }) => {
            if (data?.type === 'clusters') layout.communityRuns++;
            if (data?.type === 'positions' && data.settled && !layout.settledMs) {
              layout.settledMs = Math.round(performance.now());
            }
          });
        }
      };
      const st = {
        dts: [],
        jsTimes: [],
        lastRaf: 0,
        shadowBlurDraws: 0,
        longTasks: [],
        glRenderer: 'unknown',
        startTs: performance.now(),
      };
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            st.longTasks.push(Math.round(e.duration));
          }
        }).observe({ type: 'longtask', buffered: true });
      } catch {
        // ignore
      }

      const origRaf = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (cb) =>
        origRaf((ts) => {
          if (st.lastRaf > 0) st.dts.push(ts - st.lastRaf);
          st.lastRaf = ts;
          const t0 = performance.now();
          cb(ts);
          st.jsTimes.push(performance.now() - t0);
        });

      const proto2d = CanvasRenderingContext2D.prototype;
      const origFill = proto2d.fill;
      proto2d.fill = function (...args) {
        if (this.shadowBlur > 0) st.shadowBlurDraws++;
        return origFill.apply(this, args);
      };
      const origStroke = proto2d.stroke;
      proto2d.stroke = function (...args) {
        if (this.shadowBlur > 0) st.shadowBlurDraws++;
        return origStroke.apply(this, args);
      };

      const origGetCtx = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, attrs) {
        const ctx = origGetCtx.call(this, type, attrs);
        if (ctx && (type === 'webgl' || type === 'experimental-webgl')) {
          try {
            const dbg = ctx.getExtension('WEBGL_debug_renderer_info');
            st.glRenderer = dbg
              ? ctx.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
              : ctx.getParameter(ctx.RENDERER);
          } catch {
            // ignore
          }
        }
        return ctx;
      };

      window.__gateReset = () => {
        st.dts = [];
        st.jsTimes = [];
        st.lastRaf = 0;
        st.shadowBlurDraws = 0;
        st.longTasks = [];
        st.startTs = performance.now();
      };
      window.__gateSnap = () => {
        const pct = (arr, p) => {
          if (!arr.length) return 0;
          const s = arr.slice().sort((a, b) => a - b);
          return s[Math.min(s.length - 1, Math.floor(s.length * p))];
        };
        const elapsedSec = Math.max(0.001, (performance.now() - st.startTs) / 1000);
        const frames = Math.max(1, st.jsTimes.length);
        const jsAvgMs = st.jsTimes.reduce((a, b) => a + b, 0) / frames;
        return {
          glRenderer: st.glRenderer,
          frames: st.jsTimes.length,
          fps: +(st.jsTimes.length / elapsedSec).toFixed(1),
          dtP95Ms: +pct(st.dts, 0.95).toFixed(2),
          dtMaxMs: +(st.dts.length ? Math.max(...st.dts) : 0).toFixed(2),
          jsAvgMs: +jsAvgMs.toFixed(2),
          jsP95Ms: +pct(st.jsTimes, 0.95).toFixed(2),
          shadowBlurPerFrame: +(st.shadowBlurDraws / frames).toFixed(2),
          longTasks: st.longTasks.slice(),
        };
      };
    }, mockRelay.url);

    // 1. Boot + 100k settle
    const bootStart = Date.now();
    await page.goto(staticSrv.url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => {
        const txt = document.body?.innerText || '';
        return window.__layoutPerf.settledMs > 0 && txt.includes('stars') && txt.includes('clusters');
      },
      null,
      { timeout: 45_000 },
    );
    const bootMs = Date.now() - bootStart;
    await page.waitForTimeout(700);
    const bootSnap = await page.evaluate(() => window.__gateSnap());
    const bootLongTaskTotalMs = bootSnap.longTasks.reduce((a, b) => a + b, 0);
    let peakHeapMB = (await readMemoryMetrics(cdp)).jsHeapUsedMB;

    // 2. Stationary idle (2s)
    mockRelay.resetWindow();
    await page.evaluate(() => window.__gateReset());
    await page.waitForTimeout(2000);
    const idleSnap = await page.evaluate(() => window.__gateSnap());
    const idleWsReqs = mockRelay.getWindowReqs();

    const drags = {};

    // 3. 2D Overview pan drag (Automatic communities, Topics ON)
    mockRelay.resetWindow();
    await page.evaluate(() => window.__gateReset());
    await continuousDrag(page, 2000, 720, 450, 100);
    drags.overview2D = {
      ...(await page.evaluate(() => window.__gateSnap())),
      wsReqs: mockRelay.getWindowReqs(),
    };

    // 4. 2D automatic communities zoomed-in pan drag (verifies debounced topic scan stays quiet mid-drag)
    await page.waitForTimeout(1200);
    for (let i = 0; i < 4; i++) {
      await page.getByLabel('Zoom in').click();
      await page.waitForTimeout(100);
    }
    await page.waitForTimeout(1200);
    peakHeapMB = Math.max(peakHeapMB, (await readMemoryMetrics(cdp)).jsHeapUsedMB);
    mockRelay.resetWindow();
    await page.evaluate(() => window.__gateReset());
    await continuousDrag(page, 2000, 720, 450, 140);
    drags.detail2D = {
      ...(await page.evaluate(() => window.__gateSnap())),
      wsReqs: mockRelay.getWindowReqs(),
    };

    // 5. 3D automatic communities orbit drag
    await page.getByLabel('Fit graph to view').click();
    await page.waitForTimeout(300);
    await page.getByRole('checkbox', { name: /3D/i }).click();
    await page.waitForTimeout(1200);
    mockRelay.resetWindow();
    await page.evaluate(() => window.__gateReset());
    await continuousDrag(page, 2000, 720, 450, 120);
    drags.orbit3D = {
      ...(await page.evaluate(() => window.__gateSnap())),
      wsReqs: mockRelay.getWindowReqs(),
    };

    // 6. Card open/close memory & DOM leak check
    const preCardMem = await readMemoryMetrics(cdp, true);
    const preLiveDom = await page.evaluate(() => document.getElementsByTagName('*').length);
    await page.locator('[data-testid="topbar-viewing-as-toggle"]').click();
    await page.locator('[data-testid="profile-scroll-body"]').waitFor({ state: 'visible', timeout: 5_000 });
    await page.waitForTimeout(400);
    peakHeapMB = Math.max(peakHeapMB, (await readMemoryMetrics(cdp)).jsHeapUsedMB);
    const closeBtn = page.getByRole('button', { name: 'Close profile' });
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click();
    } else {
      await page.keyboard.press('Escape');
    }
    await page.waitForTimeout(400);
    const postGcMem = await readMemoryMetrics(cdp, true);
    const postLiveDom = await page.evaluate(() => document.getElementsByTagName('*').length);
    peakHeapMB = Math.max(peakHeapMB, postGcMem.jsHeapUsedMB);

    const httpStats = staticSrv.getStats();
    const wsStats = mockRelay.getStats();

    return {
      glRenderer: bootSnap.glRenderer,
      boot: {
        bootMs,
        ...(await page.evaluate(() => window.__layoutPerf)),
        longTasks: bootSnap.longTasks,
        longTaskTotalMs: bootLongTaskTotalMs,
      },
      idle: {
        ...idleSnap,
        wsReqs: idleWsReqs,
      },
      drags,
      memory: {
        peakJsHeapMB: +peakHeapMB.toFixed(1),
        postGcJsHeapMB: postGcMem.jsHeapUsedMB,
        liveDomNodes: postLiveDom,
        domLeakDelta: Math.max(0, postLiveDom - preLiveDom),
        cdpNodesPre: preCardMem.domNodes,
        cdpNodesPost: postGcMem.domNodes,
      },
      bandwidth: {
        httpTransferBytes: httpStats.bytesServed,
        httpRequests: httpStats.requestsServed,
        totalWsReqs: wsStats.totalReqs,
        wsBytesIn: wsStats.totalBytesIn,
        wsBytesOut: wsStats.totalBytesOut,
        unproxiedExternalImageUrls: Array.from(unproxiedExternalImageUrls),
      },
    };
  } finally {
    await browser.close();
    await new Promise((r) => mockRelay.wss.close(() => r()));
    await new Promise((r) => staticSrv.server.close(() => r()));
  }
}

function fmtMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

function fmtKB(bytes) {
  return `${(bytes / 1024).toFixed(1)}KB`;
}

async function main() {
  const opts = parsePerfGateArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`Usage: node ./scripts/perf-release-gate.mjs [--dist <dir>] [--report <path>] [--size-only]`);
    return;
  }

  const dist = auditDistBudgets(opts.distDir);
  const runtime = opts.sizeOnly ? null : await runBrowserAudit(opts.distDir);
  const report = {
    generatedAt: new Date().toISOString(),
    dist,
    runtime,
  };
  const verdict = evaluatePerfReport(report, DEFAULT_PERF_BUDGETS);
  writeFileSync(opts.reportPath, JSON.stringify({ ...report, verdict }, null, 2));

  const distSummary = `dist=${fmtMB(dist.totalDistBytes)} js=${fmtKB(dist.totalJsGzipBytes)}gz (entry=${fmtKB(dist.entryJsGzipBytes)}gz) css=${fmtKB(dist.totalCssGzipBytes)}gz`;
  if (!runtime) {
    console.log(`[perf-gate] ${verdict.ok ? 'PASS' : 'FAIL'} (size-only) | ${distSummary}`);
  } else {
    const hwTag = isSoftwareWebGLRenderer(runtime.glRenderer) ? 'sw-gl' : 'hw-gl';
    const dragSummary = Object.entries(runtime.drags)
      .map(
        ([k, v]) =>
          `${k}:${v.fps}fps(jsP95=${v.jsP95Ms}ms,lt=${v.longTasks.length},blur=${v.shadowBlurPerFrame},ws=${v.wsReqs})`,
      )
      .join(' ');
    console.log(
      `[perf-gate] ${verdict.ok ? 'PASS' : 'FAIL'} (${hwTag}) | ${distSummary} | settled=${runtime.boot.settledMs}ms bootLT=${runtime.boot.longTaskTotalMs}ms idleJS=${runtime.idle.jsAvgMs}ms | ${dragSummary} | heap=${runtime.memory.peakJsHeapMB}MB(gc=${runtime.memory.postGcJsHeapMB}MB) dom=${runtime.memory.liveDomNodes}(+${runtime.memory.domLeakDelta},cdp=${runtime.memory.cdpNodesPre}->${runtime.memory.cdpNodesPost}) | http=${fmtMB(runtime.bandwidth.httpTransferBytes)} wsReqs=${runtime.bandwidth.totalWsReqs}`,
    );
  }
  console.log(`[perf-gate] report: ${opts.reportPath}`);

  if (!verdict.ok) {
    for (const f of verdict.failures) {
      console.error(`  FAIL: ${f}`);
    }
    process.exitCode = 1;
  }
}

if (
  import.meta.main ??
  (process.argv[1] &&
    existsSync(process.argv[1]) &&
    import.meta.url === pathToFileURLSafe(process.argv[1]))
) {
  main().catch((err) => {
    console.error('[perf-gate] error:', err);
    process.exitCode = 1;
  });
}

function pathToFileURLSafe(p) {
  return new URL(`file://${path.resolve(p).replace(/\\/g, '/')}`).href;
}
