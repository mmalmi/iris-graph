import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// @ts-expect-error -- release script is a standalone .mjs entry point
import { createReleasePlan, parseArgs, resolveCliReleaseEnv } from "../scripts/release-hashtree.mjs";

describe("Hashtree web app release", () => {
  it("parses default and overridden release arguments", () => {
    expect(parseArgs([])).toEqual({
      help: false,
      dryRun: false,
      tree: "graph",
      cloudflare: false,
      pagesProject: "iris-graph",
      pagesBranch: "master",
    });
    expect(parseArgs(["--", "--dry-run", "--tree", "graph-preview", "--cloudflare"])).toEqual({
      help: false,
      dryRun: true,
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
        "publish",
      ]);
      expect(plan.steps[1].env).toEqual({ VITE_BASE_PATH: "/" });
      expect(plan.steps[2].command).toEqual([
        process.execPath,
        fakeGate,
        "--dist",
        plan.distDir,
        "--tree",
        "graph",
        "--htree",
        "/usr/local/bin/htree",
      ]);

      const sitePlan = createReleasePlan(parseArgs(["--cloudflare"]), {
        IRIS_NATIVE_RELEASE_GATE: fakeGate,
        HTREE_BIN: "/usr/local/bin/htree",
      });
      expect(sitePlan.steps.map((step: { id: string }) => step.id)).toEqual([
        "test",
        "build",
        "publish",
        "deploy",
      ]);
      expect(sitePlan.steps[3].command).toEqual([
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
    expect(dryPlan.steps[2].command[1]).toBe("$IRIS_NATIVE_RELEASE_GATE");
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
    expect(appSource).toContain("decodeAppCardRoute({ paramSelectedUser, paramTopicTag, paramClusterId })");
  });
});
