import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), '..');
const defaultTreeName = 'graph';
const defaultPagesProject = 'iris-graph';
const defaultPagesBranch = 'master';
const defaultDriveAppBin = '/Applications/Iris Drive.app/Contents/MacOS/idrive';
const distDir = path.join(repoRoot, 'dist');
const perfGateScript = path.join(repoRoot, 'scripts', 'perf-release-gate.mjs');
const treeLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isExistingFile(filePath) {
  return Boolean(filePath && statSync(filePath, { throwIfNoEntry: false })?.isFile());
}

export function resolveCliReleaseEnv(
  env = process.env,
  {
    workspaceRoot = path.resolve(repoRoot, '..'),
    homeDir = os.homedir(),
    driveAppBin = defaultDriveAppBin,
  } = {},
) {
  const resolved = { ...env };
  if (!`${resolved.IRIS_NATIVE_RELEASE_GATE ?? ''}`.trim()) {
    const siblingGate = path.join(workspaceRoot, 'iris-apps', 'scripts', 'native-release-gate.mjs');
    if (isExistingFile(siblingGate)) {
      resolved.IRIS_NATIVE_RELEASE_GATE = siblingGate;
    }
  }
  if (!`${resolved.IRIS_DRIVE_BIN ?? ''}`.trim() && isExistingFile(driveAppBin)) {
    resolved.IRIS_DRIVE_BIN = driveAppBin;
  }
  if (!`${resolved.HTREE_BIN ?? ''}`.trim()) {
    const cargoHtree = path.join(homeDir, '.cargo', 'bin', 'htree');
    if (isExistingFile(cargoHtree)) {
      resolved.HTREE_BIN = cargoHtree;
    }
  }
  return resolved;
}

export function parseArgs(argv) {
  const args = [...argv].filter((arg, index) => !(arg === '--' && index === 0));
  let tree = defaultTreeName;
  let dryRun = false;
  let skipPerfGate = false;
  let cloudflare = false;
  let pagesProject = defaultPagesProject;
  let pagesBranch = defaultPagesBranch;

  while (args.length > 0) {
    const arg = args.shift();
    if (arg === '-h' || arg === '--help') {
      return { help: true };
    }
    if (arg === '--') {
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--skip-perf-gate') {
      skipPerfGate = true;
      continue;
    }
    if (arg === '--cloudflare') {
      cloudflare = true;
      continue;
    }
    if (arg === '--pages-project') {
      const value = args.shift();
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --pages-project');
      }
      pagesProject = value;
      continue;
    }
    if (arg === '--pages-branch') {
      const value = args.shift();
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --pages-branch');
      }
      pagesBranch = value;
      continue;
    }
    if (arg === '--tree') {
      const value = args.shift();
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --tree');
      }
      tree = value;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (!treeLabel.test(tree)) {
    throw new Error(`Invalid Hashtree tree label: ${tree}`);
  }

  return { help: false, dryRun, skipPerfGate, tree, cloudflare, pagesProject, pagesBranch };
}

export function resolveNativeReleaseGate(env = process.env, { dryRun = false } = {}) {
  const gate = env.IRIS_NATIVE_RELEASE_GATE;
  if (gate) {
    assert.ok(
      path.isAbsolute(gate) && statSync(gate, { throwIfNoEntry: false })?.isFile(),
      'Set IRIS_NATIVE_RELEASE_GATE to the installed Iris Apps native release runner',
    );
    return gate;
  }
  if (dryRun) {
    return '$IRIS_NATIVE_RELEASE_GATE';
  }
  throw new Error('Set IRIS_NATIVE_RELEASE_GATE to the installed Iris Apps native release runner');
}

export function createReleasePlan(options, env = process.env) {
  const gate = resolveNativeReleaseGate(env, { dryRun: options.dryRun });
  const htree = env.HTREE_BIN || 'htree';
  const wrangler = env.WRANGLER_BIN || 'wrangler';

  const steps = [
    {
      id: 'test',
      label: 'Run unit tests',
      command: ['pnpm', 'run', 'test'],
      cwd: repoRoot,
    },
    {
      id: 'build',
      label: 'Build Social Graph web app',
      command: ['pnpm', 'run', 'build'],
      cwd: repoRoot,
      env: { VITE_BASE_PATH: '/' },
    },
  ];

  if (!options.skipPerfGate) {
    steps.push({
      id: 'perf',
      label: 'Run performance, memory, and bandwidth release gate',
      command: [process.execPath, perfGateScript, '--dist', distDir],
      cwd: repoRoot,
    });
  }

  steps.push({
    id: 'publish',
    label: 'Verify and promote Social Graph through native Iris Drive',
    command: [
      process.execPath,
      gate,
      '--dist',
      distDir,
      '--tree',
      options.tree,
      '--htree',
      htree,
    ],
    cwd: repoRoot,
  });

  if (options.cloudflare) {
    steps.push({
      id: 'deploy',
      label: 'Deploy Social Graph to Cloudflare Pages (graph.iris.to)',
      command: [
        wrangler,
        'pages',
        'deploy',
        distDir,
        '--project-name',
        options.pagesProject || defaultPagesProject,
        '--branch',
        options.pagesBranch || defaultPagesBranch,
      ],
      cwd: repoRoot,
    });
  }

  return {
    tree: options.tree,
    distDir,
    steps,
  };
}

export function usage() {
  return `Usage: pnpm run release:hashtree [--tree <name>] [--cloudflare] [--dry-run]
       pnpm run release:site [--dry-run]

Run tests, build dist/, stage it on Hashtree, verify the staged build
through a fresh Iris Drive profile, promote the verified CID to the live tree,
and (with --cloudflare / release:site) deploy dist/ to Cloudflare Pages.

Options:
  --tree <name>            Hashtree mutable tree name (default: ${defaultTreeName})
  --cloudflare             Also deploy dist/ to Cloudflare Pages (${defaultPagesProject})
  --pages-project <name>   Cloudflare Pages project name (default: ${defaultPagesProject})
  --pages-branch <branch>  Cloudflare Pages branch (default: ${defaultPagesBranch})
  --skip-perf-gate         Skip browser performance, memory, and bandwidth gate
  --dry-run                Print planned release steps without executing them

Environment (auto-discovered from sibling iris-apps / Iris Drive.app / ~/.cargo/bin when unset):
  IRIS_NATIVE_RELEASE_GATE  Absolute path to iris-apps/scripts/native-release-gate.mjs
  IRIS_DRIVE_BIN            Installed idrive binary used for native verification
  HTREE_BIN                 Installed htree CLI binary (default: htree)
  WRANGLER_BIN              Wrangler CLI binary for --cloudflare (default: wrangler)
`;
}

function createDefaultRunner(baseEnv = process.env) {
  return function defaultRunner(step) {
    const result = spawnSync(step.command[0], step.command.slice(1), {
      cwd: step.cwd,
      env: step.env ? { ...baseEnv, ...step.env } : baseEnv,
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`${step.label} failed with exit code ${result.status ?? 1}`);
    }
  };
}

export function runRelease(options, env = process.env, runner = undefined) {
  const effectiveRunner = runner ?? createDefaultRunner(env);
  const plan = createReleasePlan(options, env);
  if (options.dryRun) {
    return plan;
  }

  for (const step of plan.steps) {
    if (step.id === 'publish') {
      assert.ok(
        statSync(path.join(distDir, 'index.html'), { throwIfNoEntry: false })?.isFile(),
        'Built web app output must contain index.html',
      );
      copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(distDir, 'LICENSE'));
    }
    effectiveRunner(step);
  }

  return plan;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }

  const releaseEnv = resolveCliReleaseEnv(process.env);
  const plan = runRelease(options, releaseEnv);
  if (options.dryRun) {
    console.log(usage());
    for (const step of plan.steps) {
      console.log(`${step.id}: ${step.command.join(' ')} (cwd: ${step.cwd})`);
    }
  }
}

if (
  import.meta.main ??
  (process.argv[1] &&
    existsSync(process.argv[1]) &&
    import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
