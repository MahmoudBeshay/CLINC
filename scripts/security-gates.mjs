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
//   sast        Semgrep SAST over the src/ dirs (--config auto, any finding fails)
//   trivy-fs    Trivy filesystem scan: lockfile vulns + committed secrets (MEDIUM+)
//   trivy-image <image...>  (Task 9)
//   dast        (Task 8)
//   load        (Task 7)
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const IMAGES = {
  semgrep: 'semgrep/semgrep:latest',
  trivy: 'aquasec/trivy:latest',
};

// Explicit src dirs to SAST (excludes generated code, tests, config).
const SRC_DIRS = ['apps/api/src', 'apps/web/src', 'packages/shared/src'];

const SEMGREP_EXCLUDES = 'node_modules,dist,.next,graphify-out,e2e/reports';
const TRIVY_SKIP_DIRS = 'node_modules,graphify-out';

const STUBS = new Set(['trivy-image', 'dast', 'load']);
const COMMANDS = new Set(['sast', 'trivy-fs', ...STUBS]);

/**
 * Spawn `docker run --rm -v <root>:/repo -w /repo <image> <args...>`,
 * streaming stdout/stderr and resolving with the scanner's exit code.
 * No shell is involved — no path interpolation risk.
 */
function dockerRun(image, args) {
  return new Promise((resolve) => {
    const child = spawn(
      'docker',
      ['run', '--rm', '-v', `${REPO_ROOT}:/repo`, '-w', '/repo', image, ...args],
      { stdio: 'inherit' },
    );
    child.on('error', (err) => {
      console.error(`security-gates: failed to start docker: ${err.message}`);
      resolve(127);
    });
    child.on('close', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

/**
 * Read .semgrep-allowlist: one rule ID per line; blank lines and lines starting
 * with # are ignored; a trailing `# <justification> #<issue>` comment is stripped.
 */
function semgrepAllowlistRuleIds() {
  const file = path.join(REPO_ROOT, '.semgrep-allowlist');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.split('#')[0].trim())
    .filter(Boolean);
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

function usage() {
  console.error(`Usage: node scripts/security-gates.mjs <sast|trivy-fs|trivy-image|dast|load>`);
  console.error('  sast         Semgrep SAST over src dirs');
  console.error('  trivy-fs     Trivy lockfile-vuln + secret scan of the working tree');
  console.error('  trivy-image  Trivy image scan (Task 9)');
  console.error('  dast         ZAP baseline DAST (Task 8)');
  console.error('  load         k6 load smoke (Task 7)');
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
  const code = cmd === 'sast' ? await sast() : await trivyFs();
  process.exit(code);
}

main();
