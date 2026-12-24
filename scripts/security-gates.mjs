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
//   trivy-image <image...>  Trivy image scan (MEDIUM+, .trivyignore) per image
//                           (docker save -> tar -> trivy image --input; the
//                           trivy container has no docker-socket access)
//   dast        ZAP DAST: API (OpenAPI-driven, staff + patient bearer) + web
//               (anonymous spider); baseline-0 vs infra/zap/README.md
//   load        k6 availability load smoke (e2e/load/smoke.js, docker grafana/k6)
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  // docs 09 lists "zaproxy/zaproxy", but that repository does not exist on
  // Docker Hub (pull denied, verified 2026-12-23); the official ZAP image is
  // published on ghcr.io. Docs 09 should be updated to match (design doc —
  // needs review, like the k6 note above).
  zap: 'ghcr.io/zaproxy/zaproxy:latest',
};

// Explicit src dirs to SAST (excludes generated code, tests, config).
const SRC_DIRS = ['apps/api/src', 'apps/web/src', 'packages/shared/src'];

const SEMGREP_EXCLUDES = 'node_modules,dist,.next,graphify-out,e2e/reports';
// .superpowers: local SDD/agent workflow state (briefs, reports, review
// diffs) — machine-local like graphify-out, gitignored, never committed.
// Review diffs quote the synthetic fixture key from
// scripts/security-gates.test.mjs, which the secret scanner would flag.
// e2e/reports: git-ignored machine-local scanner artifact dir (docs 09) —
// locally rendered ZAP DAST plans/scripts contain dev tokens BY DESIGN and
// the fs secret scan walks the filesystem, not git, so without this skip a
// local `npm run scan:trivy:fs` fails on artifacts of a local DAST run
// (verified 2026-12-24: jwt-token MEDIUM on e2e/reports/zap/scripts-*/
// httpSender/auth-*.js). On CI the dir is absent (fresh checkout), so the
// committed-secret gate is unaffected; the secret gate's target is what is
// committed, and this dir is never committed.
const TRIVY_SKIP_DIRS = 'node_modules,graphify-out,.superpowers,e2e/reports';

const STUBS = new Set();
const COMMANDS = new Set(['audit', 'sast', 'trivy-fs', 'trivy-image', 'load', 'dast', ...STUBS]);

/**
 * Spawn `docker run --rm [-e VAR=... ...] [-v EXTRA ...] [--add-host host-gateway] -v <root>:/repo -w /repo <image> <args...>`,
 * streaming stdout/stderr and resolving with the contract exit code: 0 when the
 * scanner exits 0, 1 for ANY other outcome (non-zero exit code — e.g. k6's 99
 * threshold-breach code — or termination by signal) or a docker spawn failure.
 * Raw scanner codes must never leak out; the dispatcher's 2 (usage/stub) is set
 * before any docker call and stays 2. No shell is involved — no path
 * interpolation risk.
 */
function dockerExec(args) {
  return new Promise((resolve) => {
    const child = spawn('docker', args, { stdio: 'inherit' });
    child.on('error', (err) => {
      console.error(`security-gates: failed to start docker: ${err.message}`);
      resolve(1);
    });
    // code is null when the process was killed by a signal — that is not a
    // clean exit, so it maps to 1 as well.
    child.on('close', (code) => resolve(code === 0 ? 0 : 1));
  });
}

function dockerRun(image, args, { env = [], volumes = [], hostGateway = false } = {}) {
  return dockerExec([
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
  ]);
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
 * Image gate: `trivy image --severity MEDIUM --exit-code 1` per image, with the
 * same .trivyignore the fs scan uses (justified vuln IDs apply to image
 * findings too). Arg contract: `trivy-image <image> [<image> ...]` — at least
 * one image tag is required (missing → usage + exit 2). Images must be local
 * (built on this machine/runner); scanning stops at the first failing image.
 *
 * The image bytes reach trivy via `docker save` → tar → `trivy image --input`:
 * the trivy container has no docker-socket access (the runner's socket is not
 * exposed to scanner containers — verified 2026-12-24: trivy inside the
 * container fails with "unable to inspect the image" for local tags on both
 * Windows and ubuntu). The tar is written under e2e/reports/trivy-image
 * (git-ignored machine-local artifact dir, docs 09) so it is visible at
 * /repo, and deleted after each scan.
 */
async function trivyImage(images) {
  if (images.length === 0) {
    console.error('security-gates: trivy-image requires at least one image tag');
    usage();
    return 2;
  }
  const tarDir = path.join(REPO_ROOT, 'e2e', 'reports', 'trivy-image');
  mkdirSync(tarDir, { recursive: true });
  for (const image of images) {
    // ':' and '/' are not usable in the container-side tar name.
    const tarName = `${image.replace(/[:/]/g, '-')}.tar`;
    const tar = path.join(tarDir, tarName);
    const saved = await new Promise((resolve) => {
      const child = spawn('docker', ['save', image, '-o', tar], {
        stdio: ['ignore', 'ignore', 'inherit'],
      });
      child.on('error', (err) => {
        console.error(`security-gates: failed to start docker save: ${err.message}`);
        resolve(1);
      });
      child.on('close', (code) => resolve(code === 0 ? 0 : 1));
    });
    if (saved !== 0) {
      console.error(`security-gates: trivy-image — docker save failed for ${image}`);
      return 1;
    }
    console.log(`security-gates: trivy-image — scanning ${image}`);
    try {
      const code = await dockerRun(IMAGES.trivy, [
        'image',
        '--input',
        `/repo/e2e/reports/trivy-image/${tarName}`,
        '--severity',
        'MEDIUM',
        '--exit-code',
        '1',
        '--ignorefile',
        '/repo/.trivyignore',
      ]);
      if (code !== 0) {
        console.error(`security-gates: trivy-image — ${image}: MEDIUM+ finding(s)`);
        return code;
      }
    } finally {
      rmSync(tar, { force: true });
    }
  }
  return 0;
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

// --- DAST (Task 8) ----------------------------------------------------------

// Synthetic dev-seed fixture identities (see infra/zap/README.md, "Users").
// The dev OTP is fixed; request + verify are back-to-back and the code is
// single-use, so they must not be split across time or processes.
const DAST_STAFF = { phone: '+201001000004', password: 'Dev-Only-Password-123!' };
const DAST_PATIENT = { phone: '+201002000001', otp: '123456' };
const DAST_USER_ORDER = ['staff', 'patient'];
// Git-ignored render/report dir (docs 09: "e2e/reports/ is git-ignored").
const ZAP_OUT_DIR = path.join('e2e', 'reports', 'zap');

/**
 * Parse a scan target. The ZAP container's `localhost` is the container
 * itself, so a host-local target is routed through host.docker.internal
 * (host-gateway) — mirroring load(): rewrite ONLY when the host is exactly
 * `localhost` (a substring replace would also hit e.g. notlocalhost.host).
 */
function parseScanTarget(value, label) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} is not a valid URL: ${value}`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`${label} must use http (the dev stack is not TLS): ${value}`);
  }
  if (parsed.hostname === 'localhost') {
    parsed.hostname = 'host.docker.internal';
  }
  // new URL() adds a trailing '/' when the input had none; the plan templates
  // concatenate paths after {{..._TARGET}}, so drop it (same handling as load()).
  return { url: parsed.toString().replace(/\/$/, ''), hostPort: parsed.host };
}

async function postJson(base, urlPath, body) {
  const res = await fetch(new URL(urlPath, base).toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    // Status + path only: response bodies may echo request data (no
    // secrets/PHI in logs).
    throw new Error(`POST ${urlPath} -> HTTP ${res.status}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`POST ${urlPath} -> non-JSON response`);
  }
}

async function mintStaffToken(apiBase) {
  const json = await postJson(apiBase, '/api/v1/auth/staff/login', DAST_STAFF);
  const token = json?.accessToken;
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('staff login response has no accessToken');
  }
  return token;
}

async function mintPatientToken(apiBase) {
  await postJson(apiBase, '/api/v1/auth/patient/otp/request', { phone: DAST_PATIENT.phone });
  const json = await postJson(apiBase, '/api/v1/auth/patient/otp/verify', {
    phone: DAST_PATIENT.phone,
    code: DAST_PATIENT.otp,
  });
  const token = json?.data?.access;
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('patient OTP verify response has no data.access');
  }
  return token;
}

/** Render an infra/zap template; every {{PLACEHOLDER}} must be provided. */
function renderZapTemplate(templateFile, vars) {
  const text = readFileSync(path.join(REPO_ROOT, 'infra', 'zap', templateFile), 'utf8');
  return text.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    if (!(key in vars)) {
      throw new Error(`unrendered placeholder {{${key}}} in infra/zap/${templateFile}`);
    }
    return String(vars[key]);
  });
}

async function runZapPlan(planFile) {
  // The image has no ENTRYPOINT (verified): the first arg after the image is
  // the executable. The plan (in) and the report (out) travel through the
  // mounted, git-ignored e2e/reports/zap dir (container path /zap/wrk).
  //
  // The token-bearing scripts-*/httpSender/ tree is copied into the container
  // after `docker create` — it is NOT read from the mount: on the CI runner
  // (2026-12-24, deterministic across re-runs) the mounted plan file was
  // visible while the script subdirectories were not (ZAP: "Loaded 0
  // script(s)"); the same mount works on dev machines, so the scripts avoid
  // the host mount entirely to keep the gate platform-independent.
  const wrk = path.join(REPO_ROOT, ZAP_OUT_DIR);
  const name = `cms-zap-${process.pid}-${planFile.replace(/[^a-z0-9-]/gi, '-')}`;
  const user = /^plan-api-(staff|patient)\.yml$/.exec(planFile)?.[1];
  if (
    (
      await dockerExec([
        'create',
        '--name',
        name,
        '-v',
        `${wrk}:/zap/wrk`,
        '--add-host',
        'host.docker.internal:host-gateway',
        IMAGES.zap,
        '/zap/zap.sh',
        '-cmd',
        '-autorun',
        `/zap/wrk/${planFile}`,
      ])
    ) !== 0
  ) {
    await dockerExec(['rm', '-f', name]);
    return 1;
  }
  let code = 0;
  try {
    if (user) {
      code = await dockerExec([
        'cp',
        path.join(wrk, `scripts-${user}`),
        `${name}:/zap/wrk/scripts-${user}`,
      ]);
    }
    if (code === 0) {
      code = await dockerExec(['start', '-a', name]);
    }
    return code;
  } finally {
    await dockerExec(['rm', '-f', name]);
  }
}

/**
 * Baseline rule IDs from the "## Baseline" section of infra/zap/README.md —
 * one entry per line, `<ruleId> # <justification> #<issue>` (the repo-wide
 * baseline format). A bare ID without a justification is NOT a valid entry,
 * so it is ignored rather than silently whitelisting a rule.
 */
export function zapBaselineRuleIds() {
  const readme = path.join(REPO_ROOT, 'infra', 'zap', 'README.md');
  if (!existsSync(readme)) return [];
  const ids = new Set();
  let inBaseline = false;
  for (const line of readFileSync(readme, 'utf8').split(/\r?\n/)) {
    if (/^##\s+Baseline\b/.test(line)) {
      inBaseline = true;
      continue;
    }
    if (inBaseline && /^##\s/.test(line)) break;
    if (inBaseline) {
      const match = line.match(/^\s*(\d+)\s+#\s+\S.*#\S/);
      if (match) ids.add(match[1]);
    }
  }
  return [...ids];
}

/**
 * Collect findings from ZAP traditional-JSON reports:
 * { site: { "<idx>": { "@name", "@host", "@port", "@ssl", alerts: [...] } } }
 * (verified field names: pluginid / riskdesc / alert, all lowercase).
 */
export function zapFindingsFromReports(reports) {
  const findings = [];
  for (const report of reports) {
    for (const site of Object.values(report?.site ?? {})) {
      for (const alert of site?.alerts ?? []) {
        findings.push({
          rule: String(alert.pluginid ?? ''),
          risk: alert.riskdesc ?? `riskcode=${alert.riskcode}`,
          name: alert.alert ?? alert.name ?? '(unnamed)',
          site: site['@name'] ?? site['@host'] ?? '(unknown site)',
          count: alert.count ?? 1,
        });
      }
    }
  }
  return findings;
}

/**
 * DAST gate (docs 09): ZAP baseline scan of the dev stack — the API driven
 * by its OpenAPI spec under staff + patient bearer contexts, and the web app
 * anonymously. Any alert outside the infra/zap/README.md baseline fails.
 * Tokens are minted immediately before the scan (15-min access TTL vs the
 * <=20 min budget); their values are never logged.
 */
async function dast() {
  const apiBase = process.env.DAST_TARGET || 'http://localhost:3001';
  let api;
  let web;
  try {
    api = parseScanTarget(apiBase, 'DAST_TARGET');
    if (process.env.DAST_WEB_TARGET) {
      web = parseScanTarget(process.env.DAST_WEB_TARGET, 'DAST_WEB_TARGET');
    } else {
      const derived = new URL(api.url);
      derived.port = '3000';
      web = { url: derived.toString().replace(/\/$/, ''), hostPort: derived.host };
    }
  } catch (err) {
    console.error(`security-gates: dast — ${err.message}`);
    usage();
    return 2;
  }

  const outDir = path.join(REPO_ROOT, ZAP_OUT_DIR);
  mkdirSync(outDir, { recursive: true });

  // Fresh tokens, minted on the host against the host-local API URL (the
  // container-side URL is only used by the scan itself). Only lengths are
  // logged — never the values.
  const minters = { staff: mintStaffToken, patient: mintPatientToken };
  const tokens = {};
  for (const user of DAST_USER_ORDER) {
    try {
      tokens[user] = await minters[user](apiBase);
      console.log(`security-gates: dast — minted ${user} token (${tokens[user].length} chars)`);
    } catch (err) {
      console.error(`security-gates: dast — could not mint ${user} token: ${err.message}`);
      return 1;
    }
  }

  // Render plans + the token-bearing HttpSender scripts (git-ignored).
  const plans = [];
  for (const user of DAST_USER_ORDER) {
    writeFileSync(
      path.join(outDir, `plan-api-${user}.yml`),
      renderZapTemplate('plan-api.template.yml', { USER: user, API_TARGET: api.url })
    );
    mkdirSync(path.join(outDir, `scripts-${user}`, 'httpSender'), { recursive: true });
    writeFileSync(
      path.join(outDir, `scripts-${user}`, 'httpSender', `auth-${user}.js`),
      renderZapTemplate('auth.template.js', {
        USER: user,
        API_TARGET: api.hostPort,
        TOKEN: tokens[user],
      })
    );
    plans.push(`plan-api-${user}.yml`);
  }
  writeFileSync(
    path.join(outDir, 'plan-web.yml'),
    renderZapTemplate('plan-web.template.yml', { WEB_TARGET: web.url })
  );
  plans.push('plan-web.yml');

  // Preflight: verify the bind mount exposes the rendered plans before
  // spending scan minutes on them (the scripts travel via docker cp, see
  // runZapPlan). On the CI runner (2026-12-24) part of the mounted tree was
  // invisible inside the container; this turns any repeat of that into an
  // immediate, self-explanatory gate error instead of an opaque ZAP failure.
  const renderedPlans = ['plan-api-staff.yml', 'plan-api-patient.yml', 'plan-web.yml'];
  const preflightCmd =
    renderedPlans.map((file) => `test -s /zap/wrk/${file}`).join(' && ') +
    ' && echo "security-gates: dast preflight — rendered plans visible in container"';
  const preflightCode = await dockerRun(IMAGES.zap, ['/bin/sh', '-c', preflightCmd], {
    volumes: [`${path.join(REPO_ROOT, ZAP_OUT_DIR)}:/zap/wrk`],
    hostGateway: true,
  });
  if (preflightCode !== 0) {
    console.error(
      'security-gates: dast — preflight failed: the /zap/wrk bind mount does not expose ' +
        'the rendered plan files (Docker mount problem — re-run; if it persists, ' +
        'inspect the mount configuration and the runner Docker setup)'
    );
    return 1;
  }

  for (const plan of plans) {
    console.log(`security-gates: dast — running ZAP plan ${plan}`);
    const code = await runZapPlan(plan);
    if (code !== 0) {
      console.error(`security-gates: dast — ZAP plan ${plan} failed (scanner exit non-zero)`);
      return 1;
    }
  }

  const reportFiles = ['zap-api-staff.json', 'zap-api-patient.json', 'zap-web.json'].map((name) =>
    path.join(outDir, name)
  );
  const reports = [];
  for (const file of reportFiles) {
    if (!existsSync(file)) {
      console.error(`security-gates: dast — missing report: ${path.relative(REPO_ROOT, file)}`);
      return 1;
    }
    try {
      reports.push(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      console.error(`security-gates: dast — unparseable report: ${path.relative(REPO_ROOT, file)}`);
      return 1;
    }
  }

  const findings = zapFindingsFromReports(reports);
  const baselined = new Set(zapBaselineRuleIds());
  const unbaselined = findings.filter((finding) => !baselined.has(finding.rule));
  if (unbaselined.length === 0) {
    console.log(
      findings.length === 0
        ? 'security-gates: dast — 0 findings'
        : `security-gates: dast — ${findings.length} finding(s), all baselined in infra/zap/README.md`
    );
    return 0;
  }
  console.error(`security-gates: dast — ${unbaselined.length} non-baselined finding(s):`);
  for (const finding of unbaselined) {
    console.error(
      `  rule ${finding.rule} [${finding.risk}] ${finding.name} — ${finding.site} (x${finding.count})`
    );
  }
  console.error(
    'Fix the issue or add a justified baseline entry to infra/zap/README.md ' +
      '(format: <ruleId> # <justification> #<issue>).'
  );
  return 1;
}

function usage() {
  console.error(
    `Usage: node scripts/security-gates.mjs <audit|sast|trivy-fs|trivy-image|dast|load>`
  );
  console.error('  audit        npm audit (moderate+) vs .sca-baseline');
  console.error('  sast         Semgrep SAST over src dirs');
  console.error('  trivy-fs     Trivy lockfile-vuln + secret scan of the working tree');
  console.error('  trivy-image  Trivy image scan (MEDIUM+, .trivyignore): <image> [<image> ...]');
  console.error('  dast         ZAP DAST: API (OpenAPI-driven, staff+patient) + web (anonymous)');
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
  const runners = { audit, sast, 'trivy-fs': trivyFs, 'trivy-image': trivyImage, load, dast };
  // trivy-image takes image tags as args; the other runners ignore them.
  process.exit(await runners[cmd](process.argv.slice(3)));
}

// The pure report/baseline helpers are declared with `export` above for
// targeted checks; the full dast run needs Docker + a live dev stack and is
// exercised end-to-end (RED: real scan fails on findings; GREEN: clean
// fixture target exits 0).

// Run main only when executed directly (not when the module is imported).
// argv[1] can be relative ("node scripts/security-gates.mjs" via npm scripts),
// so resolve it before comparing.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
