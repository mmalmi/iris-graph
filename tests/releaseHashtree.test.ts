import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// @ts-expect-error -- release script is a standalone .mjs entry point
import { createReleasePlan, parseArgs, resolveCliReleaseEnv } from "../scripts/release-hashtree.mjs";
// @ts-expect-error -- perf release gate is a standalone .mjs entry point
import {
  DEFAULT_PERF_BUDGETS,
  auditDistBudgets,
  evaluatePerfReport,
  isSoftwareWebGLRenderer,
  parsePerfGateArgs,
} from "../scripts/perf-release-gate.mjs";

describe("Hashtree web app release", () => {
  it("parses default and overridden release arguments", () => {
    expect(parseArgs([])).toEqual({
      help: false,
      dryRun: false,
      skipPerfGate: false,
      tree: "graph",
      cloudflare: false,
      pagesProject: "iris-graph",
      pagesBranch: "master",
    });
    expect(parseArgs(["--", "--dry-run", "--skip-perf-gate", "--tree", "graph-preview", "--cloudflare"])).toEqual({
      help: false,
      dryRun: true,
      skipPerfGate: true,
      tree: "graph-preview",
      cloudflare: true,
      pagesProject: "iris-graph",
      pagesBranch: "master",
    });
    expect(parseArgs(["--help"])).toEqual({ help: true });
    expect(() => parseArgs(["--unknown"])).toThrow(/Unknown argument/);
    expect(() => parseArgs(["--tree", "Bad_Tree"])).toThrow(/Invalid Hashtree tree label/);
  });

  it("plans test, build, native release gate, and optional Cloudflare Pages steps in order", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nsg-release-gate-"));
    try {
      const fakeGate = path.join(dir, "native-release-gate.mjs");
      writeFileSync(fakeGate, "");

      const plan = createReleasePlan(parseArgs([]), {
        IRIS_NATIVE_RELEASE_GATE: fakeGate,
        HTREE_BIN: "/usr/local/bin/htree",
      });

      expect(plan.tree).toBe("graph");
      expect(plan.steps.map((step: { id: string }) => step.id)).toEqual([
        "test",
        "build",
        "perf",
        "publish",
      ]);
      expect(plan.steps[1].env).toEqual({ VITE_BASE_PATH: "/" });
      expect(plan.steps[2].command[1]).toMatch(/scripts\/perf-release-gate\.mjs$/);
      expect(plan.steps[3].command).toEqual([
        process.execPath,
        fakeGate,
        "--dist",
        plan.distDir,
        "--tree",
        "graph",
        "--htree",
        "/usr/local/bin/htree",
      ]);

      const skippedPerfPlan = createReleasePlan(parseArgs(["--skip-perf-gate"]), {
        IRIS_NATIVE_RELEASE_GATE: fakeGate,
        HTREE_BIN: "/usr/local/bin/htree",
      });
      expect(skippedPerfPlan.steps.map((step: { id: string }) => step.id)).toEqual([
        "test",
        "build",
        "publish",
      ]);

      const sitePlan = createReleasePlan(parseArgs(["--cloudflare"]), {
        IRIS_NATIVE_RELEASE_GATE: fakeGate,
        HTREE_BIN: "/usr/local/bin/htree",
      });
      expect(sitePlan.steps.map((step: { id: string }) => step.id)).toEqual([
        "test",
        "build",
        "perf",
        "publish",
        "deploy",
      ]);
      expect(sitePlan.steps[4].command).toEqual([
        "wrangler",
        "pages",
        "deploy",
        sitePlan.distDir,
        "--project-name",
        "iris-graph",
        "--branch",
        "master",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-discovers sibling native gate and local publisher binaries in CLI env", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nsg-cli-env-"));
    try {
      const gateDir = path.join(dir, "iris-apps", "scripts");
      const cargoBin = path.join(dir, ".cargo", "bin");
      mkdirSync(gateDir, { recursive: true });
      mkdirSync(cargoBin, { recursive: true });
      const fakeGate = path.join(gateDir, "native-release-gate.mjs");
      const fakeHtree = path.join(cargoBin, "htree");
      const fakeDrive = path.join(dir, "idrive");
      writeFileSync(fakeGate, "");
      writeFileSync(fakeHtree, "");
      writeFileSync(fakeDrive, "");

      const resolved = resolveCliReleaseEnv({}, {
        workspaceRoot: dir,
        homeDir: dir,
        driveAppBin: fakeDrive,
      });
      expect(resolved.IRIS_NATIVE_RELEASE_GATE).toBe(fakeGate);
      expect(resolved.HTREE_BIN).toBe(fakeHtree);
      expect(resolved.IRIS_DRIVE_BIN).toBe(fakeDrive);

      const overridden = resolveCliReleaseEnv(
        { IRIS_NATIVE_RELEASE_GATE: "/custom/gate.mjs" },
        { workspaceRoot: dir, homeDir: dir, driveAppBin: fakeDrive }
      );
      expect(overridden.IRIS_NATIVE_RELEASE_GATE).toBe("/custom/gate.mjs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires an installed IRIS_NATIVE_RELEASE_GATE for real releases but allows dry-run", () => {
    expect(() => createReleasePlan(parseArgs([]), {})).toThrow(/IRIS_NATIVE_RELEASE_GATE/);
    const dryPlan = createReleasePlan(parseArgs(["--dry-run"]), {});
    expect(dryPlan.steps[3].command[1]).toBe("$IRIS_NATIVE_RELEASE_GATE");
  });

  it("keeps catch-all routing in examples router/App so /htree/... paths render", () => {
    const routerSource = readFileSync(
      path.join(process.cwd(), "src", "utils", "router.ts"),
      "utf8"
    );
    const appSource = readFileSync(
      path.join(process.cwd(), "src", "App.svelte"),
      "utf8"
    );
    expect(routerSource).toContain("export function extractSelectedUser");
    expect(routerSource).toContain('if (!trimmed || trimmed.includes("/")) return undefined;');
    expect(appSource).toContain(
      "decodeAppCardRoute({ paramSelectedUser, paramTopicTag, paramClusterId, paramBridge })"
    );
  });

  it("evaluates perf, memory, bundle size, and bandwidth release budgets deterministically", () => {
    expect(parsePerfGateArgs(["--size-only"]).sizeOnly).toBe(true);
    expect(() => parsePerfGateArgs(["--bogus"])).toThrow(/Unknown argument/);
    expect(isSoftwareWebGLRenderer("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))")).toBe(true);
    expect(isSoftwareWebGLRenderer("ANGLE (Apple, ANGLE Metal Renderer: Apple M1)")).toBe(false);

    const dir = mkdtempSync(path.join(tmpdir(), "nsg-dist-audit-"));
    try {
      mkdirSync(path.join(dir, "assets"), { recursive: true });
      writeFileSync(path.join(dir, "index.html"), "<html></html>");
      writeFileSync(path.join(dir, "assets", "index-abc.js"), "console.log('hi');");
      writeFileSync(path.join(dir, "assets", "index-abc.css"), "body{color:white}");
      const dist = auditDistBudgets(dir);
      expect(dist.fileCount).toBe(3);
      expect(dist.entryJsGzipBytes).toBeGreaterThan(0);
      expect(dist.totalCssGzipBytes).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const healthyReport = {
      dist: {
        totalDistBytes: 11_000_000,
        totalJsRawBytes: 2_000_000,
        totalJsGzipBytes: 750_000,
        entryJsGzipBytes: 195_000,
        totalCssGzipBytes: 11_000,
      },
      runtime: {
        glRenderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M1)",
        boot: { longTaskTotalMs: 70, communityRuns: 1 },
        idle: { jsAvgMs: 0.05, shadowBlurPerFrame: 0 },
        drags: {
          overview2D: { fps: 60, dtP95Ms: 16.8, jsP95Ms: 0.6, shadowBlurPerFrame: 0, longTasks: [], wsReqs: 0 },
          orbit3D: { fps: 59.8, dtP95Ms: 16.9, jsP95Ms: 0.9, shadowBlurPerFrame: 0, longTasks: [], wsReqs: 0 },
        },
        memory: { peakJsHeapMB: 42, postGcJsHeapMB: 30, liveDomNodes: 140, domLeakDelta: 2 },
        bandwidth: { httpTransferBytes: 9_000_000, totalWsReqs: 55, unproxiedExternalImageUrls: [] },
      },
    };
    expect(evaluatePerfReport(healthyReport, DEFAULT_PERF_BUDGETS)).toEqual({ ok: true, failures: [] });

    // Regressions across FPS, shadowBlur, longTasks, mid-drag WS REQs, heap, and unproxied images must fail
    const regressed = structuredClone(healthyReport);
    regressed.runtime.boot.communityRuns = 2;
    regressed.runtime.drags.overview2D.fps = 14;
    regressed.runtime.drags.overview2D.shadowBlurPerFrame = 18;
    regressed.runtime.drags.overview2D.longTasks = [85];
    regressed.runtime.drags.overview2D.wsReqs = 3;
    regressed.runtime.memory.peakJsHeapMB = 250;
    regressed.runtime.bandwidth.unproxiedExternalImageUrls = ["https://evil.example/a.png"];
    const bad = evaluatePerfReport(regressed, DEFAULT_PERF_BUDGETS);
    expect(bad.ok).toBe(false);
    expect(bad.failures.length).toBeGreaterThanOrEqual(7);
    expect(bad.failures.some((f) => f.includes("communityRuns"))).toBe(true);

    // Software WebGL skips hardware FPS threshold while still enforcing JS/blur/longTask/WS budgets
    const swReport = structuredClone(healthyReport);
    swReport.runtime.glRenderer = "Google SwiftShader";
    swReport.runtime.drags.overview2D.fps = 18;
    swReport.runtime.drags.overview2D.dtP95Ms = 55;
    expect(evaluatePerfReport(swReport, DEFAULT_PERF_BUDGETS).ok).toBe(true);
  });
});
