#!/usr/bin/env node
// Security-gate runner (Phase 2.5).
//
// Spawns scanner Docker images so local (Windows) and CI (ubuntu) run identical
// commands. Exit-code contract (relied on by Tasks 7/8/9 and CI):
//   0  — no blocking findings
//   1  — blocking finding (or scanner failure)
//   2  — usage error (unknown/missing subcommand) or stub not implemented yet
//
// Subcommands:
//   audit       npm audit (moderate+) with versioned .sca-baseline
//   sast        Semgrep SAST over the src/ dirs (--config auto, any finding fails)
//   trivy-fs    Trivy filesystem scan: lockfile vulns + committed secrets (MEDIUM+)
//   trivy-image <image...>  (Task 9)
//   dast        (Task 8)
//   load        k6 availability load smoke (e2e/load/smoke.js, docker grafana/k6)
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const IMAGES = {
  semgrep: 'semgrep/semgrep:latest',
  trivy: 'aquasec/trivy:latest',
  // docs 09 lists "ahmeto/k6", but that image does not exist on Docker Hub
  // (pull denied, verified 2026-12-23); loadimpact/k6 is deprecated in favor
  // of grafana/k6. Docs 09 should be updated to match (design doc — needs review).
  k6: 'grafana/k6:latest',
};

// Explicit src dirs to SAST (excludes generated code, tests, config).
const SRC_DIRS = ['apps/api/src', 'apps/web/src', 'packages/shared/src'];

const SEMGREP_EXCLUDES = 'node_modules,dist,.next,graphify-out,e2e/reports';
// .superpowers: local SDD/agent workflow state (briefs, reports, review
// diffs) — machine-local like graphify-out, gitignored, never committed.
// Review diffs quote the synthetic fixture key from
// scripts/security-gates.test.mjs, which the secret scanner would flag.
const TRIVY_SKIP_DIRS = 'node_modules,graphify-out,.superpowers';

const STUBS = new Set(['trivy-image', 'dast']);
const COMMANDS = new Set(['audit', 'sast', 'trivy-fs', 'load', ...STUBS]);

/**
 * Spawn `docker run --rm [-e VAR=... ...] [-v EXTRA ...] [--add-host host-gateway] -v <root>:/repo -w /repo <image> <args...>`,
 * streaming stdout/stderr and resolving with the contract exit code: 0 when the
 * scanner exits 0, 1 for ANY other outcome (non-zero exit code — e.g. k6's 99
 * threshold-breach code — or termination by signal) or a docker spawn failure.
 * Raw scanner codes must never leak out; the dispatcher's 2 (usage/stub) is set
 * before any docker call and stays 2. No shell is involved — no path
 * interpolation risk.
 */
function dockerRun(image, args, { env = [], volumes = [], hostGateway = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(
      'docker',
      [
        'run',
        '--rm',
        ...env.flatMap((value) => ['-e', value]),
        ...volumes.flatMap((value) => ['-v', value]),
        ...(hostGateway ? ['--add-host', 'host.docker.internal:host-gateway'] : []),
        '-v',
        `${REPO_ROOT}:/repo`,
        '-w',
        '/repo',
        image,
        ...args,
      ],
      { stdio: 'inherit' }
    );
    child.on('error', (err) => {
      console.error(`security-gates: failed to start docker: ${err.message}`);
      resolve(1);
    });
    // code is null when the process was killed by a signal — that is not a
    // clean exit, so it maps to 1 as well.
    child.on('close', (code) => resolve(code === 0 ? 0 : 1));
  });
}

/**
 * Read a baseline file: one entry (rule ID or advisory ID) per line; blank
 * lines and lines starting with # are ignored; a trailing
 * `# <justification> #<issue>` comment is stripped.
 */
function baselineEntries(filename) {
  const file = path.join(REPO_ROOT, filename);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.split('#')[0].trim())
    .filter(Boolean);
}

function semgrepAllowlistRuleIds() {
  return baselineEntries('.semgrep-allowlist');
}

function scaBaselineIds() {
  return baselineEntries('.sca-baseline');
}

async function sast() {
  const excludeRuleArgs = semgrepAllowlistRuleIds().flatMap((id) => ['--exclude-rule', id]);
  // The semgrep image has no ENTRYPOINT, so the binary name goes in the args
  // (the trivy image's ENTRYPOINT is already "trivy").
  return dockerRun(IMAGES.semgrep, [
    'semgrep',
    'scan',
    '--config',
    'auto',
    '--error',
    '--exclude',
    SEMGREP_EXCLUDES,
    ...excludeRuleArgs,
    ...SRC_DIRS,
  ]);
}

async function trivyFs() {
  // .env (gitignored local secrets) is out of scope; .env.example is still scanned.
  // (Trivy >=0.58 replaced --exclude with --skip-files/--skip-dirs.)
  const common = [
    'fs',
    '/repo',
    '--ignorefile',
    '/repo/.trivyignore',
    '--skip-dirs',
    TRIVY_SKIP_DIRS,
    '--skip-files',
    '/repo/.env',
  ];
  // Two passes, not one: on trivy 0.77 (current :latest), passing --severity
  // together with the secret scanner silently suppresses ALL secret findings
  // (verified empirically — a CRITICAL AWS key is not reported when
  // "--severity MEDIUM" is present). So lockfile vulns are scanned with the
  // MEDIUM+ policy and secrets are scanned without a severity filter (all
  // built-in secret rules are HIGH/CRITICAL, so MEDIUM+ still holds).
  const vuln = await dockerRun(IMAGES.trivy, [
    ...common,
    '--scanners',
    'vuln',
    '--severity',
    'MEDIUM',
    '--exit-code',
    '1',
  ]);
  if (vuln !== 0) return vuln;
  return dockerRun(IMAGES.trivy, [...common, '--scanners', 'secret', '--exit-code', '1']);
}

/**
 * Locate npm's JS CLI without a shell: `npm` is `npm.cmd` on Windows and not
 * spawnable without one, so we run `npm-cli.js` directly with process.execPath
 * (same walking-up pattern as apps/api/test/global-setup.ts finding the
 * prisma CLI). First a project-hoisted node_modules/npm, then npm as shipped
 * with the Node.js install (Windows: beside node.exe; Linux: prefix/lib).
 */
function findNpmCli() {
  let dir = REPO_ROOT;
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(
      path.dirname(path.dirname(process.execPath)),
      'lib',
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js'
    ),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('npm CLI (npm-cli.js) not found');
}

/**
 * SCA gate: `npm audit --json --audit-level=moderate`. npm exits 1 when
 * moderate+ advisories exist — that is the expected path, not a failure.
 * Every advisory ID must be present in .sca-baseline or the gate fails.
 */
async function audit() {
  let npmCli;
  try {
    npmCli = findNpmCli();
  } catch (err) {
    console.error(`security-gates: ${err.message}`);
    return 1;
  }
  const { code, stdout } = await new Promise((resolve) => {
    const child = spawn(process.execPath, [npmCli, 'audit', '--json', '--audit-level=moderate'], {
      cwd: REPO_ROOT,
    });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.pipe(process.stderr);
    child.on('error', (err) => {
      console.error(`security-gates: failed to start npm: ${err.message}`);
      resolve({ code: 127, stdout: '' });
    });
    child.on('close', (exitCode) => resolve({ code: exitCode ?? 1, stdout: out }));
  });
  if (code !== 0 && code !== 1) {
    console.error(`security-gates: npm audit failed with exit ${code}`);
    return 1;
  }
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    console.error('security-gates: could not parse npm audit JSON output');
    return 1;
  }
  const advisoryIds = new Set();
  for (const vuln of Object.values(report.vulnerabilities ?? {})) {
    for (const via of vuln?.via ?? []) {
      if (typeof via === 'object' && typeof via.url === 'string') {
        const match = via.url.match(/advisories\/([A-Za-z0-9][A-Za-z0-9-]+)/);
        if (match) advisoryIds.add(match[1]);
      }
    }
  }
  const baselined = new Set(scaBaselineIds());
  const unbaselined = [...advisoryIds].filter((id) => !baselined.has(id));
  if (unbaselined.length === 0) {
    console.log(
      advisoryIds.size === 0
        ? 'security-gates: audit — 0 moderate+ advisories'
        : `security-gates: audit — ${advisoryIds.size} moderate+ advisories, all baselined in .sca-baseline`
    );
    return 0;
  }
  console.error(
    `security-gates: audit — ${unbaselined.length} non-baselined moderate+ advisory(ies):`
  );
  for (const id of unbaselined) console.error(`  ${id}`);
  console.error(
    'Fix the vulnerability or add a justified entry to .sca-baseline (see its header).'
  );
  return 1;
}

/**
 * Load gate: k6 availability smoke (docs 08 §5: p95 < 300 ms). The script is
 * mounted read-only (the k6 image has ENTRYPOINT "k6"); BASE_URL is injected so the
 * script itself carries no target and no secrets. k6 exits non-zero on a
 * threshold breach or a setup() failure — that IS the gate result.
 *
 * The k6 container's `localhost` is the container itself, so host-local targets
 * are routed through host.docker.internal (host-gateway) — the same command then
 * works on Windows (Docker Desktop) and on CI (ubuntu).
 */
async function load() {
  const baseUrl = process.env.BASE_URL || 'http://localhost:3001';
  // Rewrite ONLY when the host IS localhost: a substring replace would also
  // rewrite 'localhost' inside, e.g., 'notlocalhost.example.com'.
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    console.error(`security-gates: load — BASE_URL is not a valid URL: ${baseUrl}`);
    usage();
    return 2;
  }
  if (parsed.hostname === 'localhost') {
    parsed.hostname = 'host.docker.internal';
  }
  // new URL() adds a trailing '/' when the input had none, and the smoke
  // script appends '/api/...' after BASE_URL — drop it so the URL is unchanged
  // for non-localhost targets.
  let target = parsed.toString();
  if (!baseUrl.endsWith('/') && target.endsWith('/')) {
    target = target.slice(0, -1);
  }
  return dockerRun(IMAGES.k6, ['run', '/scripts/smoke.js'], {
    env: [`BASE_URL=${target}`],
    volumes: [`${path.join(REPO_ROOT, 'e2e', 'load')}:/scripts:ro`],
    hostGateway: true,
  });
}

function usage() {
  console.error(
    `Usage: node scripts/security-gates.mjs <audit|sast|trivy-fs|trivy-image|dast|load>`
  );
  console.error('  audit        npm audit (moderate+) vs .sca-baseline');
  console.error('  sast         Semgrep SAST over src dirs');
  console.error('  trivy-fs     Trivy lockfile-vuln + secret scan of the working tree');
  console.error('  trivy-image  Trivy image scan (Task 9)');
  console.error('  dast         ZAP baseline DAST (Task 8)');
  console.error('  load         k6 availability load smoke (e2e/load/smoke.js)');
}

async function main() {
  const [cmd] = process.argv.slice(2);
  if (!cmd || !COMMANDS.has(cmd)) {
    usage();
    process.exit(2);
  }
  if (STUBS.has(cmd)) {
    console.error(`security-gates: ${cmd} not implemented yet`);
    process.exit(2);
  }
  const runners = { audit, sast, 'trivy-fs': trivyFs, load };
  process.exit(await runners[cmd]());
}

main();
