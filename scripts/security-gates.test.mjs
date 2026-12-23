// Fixture test for scripts/security-gates.mjs (run via: node --test).
// (a) trivy-fs must flag a committed secret (fake AWS key in fixtures/leak.txt)
//     and pass again after the fixture is removed — proves the secret scan is
//     actually wired (Review Focus #2 in the Phase 2.5 plan).
// (b) unknown subcommands must exit 2 with a usage message.
// (c) audit must exit 1 when one accepted advisory is removed from
//     .sca-baseline and exit 0 with the full baseline (the baseline file is
//     restored in a finally, even on failure).
// The fixture key is transient (created and deleted by the test) and never
// committed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runner = path.join('scripts', 'security-gates.mjs');
const fixturesDir = path.join(root, 'fixtures');
const leakFile = path.join(fixturesDir, 'leak.txt');
// Synthetic AWS access-key-id: same AKIA + 16-char pattern as a real key.
// NOT the AWS-documented example key (AKIAIOSFODNN7EXAMPLE): trivy's built-in
// aws-access-key-id rule ignores documented example keys as known false
// positives (verified against aquasec/trivy:latest 0.77 — the example key is
// not flagged, this key is flagged CRITICAL), so the fixture would not prove
// the secret scan is wired.
const FAKE_AWS_KEY = 'AKIAQ7XK4MPZ2WRT5FBN';

/** Run the runner in a child process; capture exit code + combined output. */
function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [runner, ...args], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    return { code: 0, out: stdout };
  } catch (err) {
    const out = `${err.stdout ?? ''}${err.stderr ?? ''}`;
    return { code: typeof err.status === 'number' ? err.status : 1, out };
  }
}

test('unknown subcommand exits 2 with usage message', () => {
  const { code, out } = run(['definitely-not-a-command']);
  assert.equal(code, 2, `expected exit 2, got ${code}\n${out}`);
  assert.match(out, /usage/i, `expected a usage message, got:\n${out}`);
});

test('trivy-fs fails on a committed secret and passes after removal', () => {
  mkdirSync(fixturesDir, { recursive: true });
  writeFileSync(leakFile, `aws_access_key_id = ${FAKE_AWS_KEY}\n`);
  let dirty;
  try {
    dirty = run(['trivy-fs']);
    assert.equal(
      dirty.code,
      1,
      `expected exit 1 while ${path.relative(root, leakFile)} exists, got ${dirty.code}\n${dirty.out}`
    );
    assert.match(
      dirty.out,
      /leak\.txt|aws/i,
      `expected the leak fixture in the finding output, got:\n${dirty.out}`
    );
  } finally {
    rmSync(leakFile, { force: true });
    rmSync(fixturesDir, { recursive: true, force: true });
  }
  const clean = run(['trivy-fs']);
  assert.equal(
    clean.code,
    0,
    `expected exit 0 after removing the fixture, got ${clean.code}\n${clean.out}`
  );
});

test('audit fails with a removed baseline entry and passes with the full baseline', () => {
  const baselineFile = path.join(root, '.sca-baseline');
  const original = readFileSync(baselineFile, 'utf8');
  // Drop one accepted advisory (the zod entry from task-2-report.md §5.3) so
  // the audit must report it as non-baselined and fail.
  const probeId = 'GHSA-mrhx-c7xc-m3w5';
  const reduced = original
    .split(/\r?\n/)
    .filter((line) => !line.includes(probeId))
    .join('\n');
  writeFileSync(baselineFile, reduced);
  try {
    const dirty = run(['audit']);
    assert.equal(
      dirty.code,
      1,
      `expected exit 1 with ${probeId} removed from .sca-baseline, got ${dirty.code}\n${dirty.out}`
    );
    assert.match(
      dirty.out,
      new RegExp(probeId),
      `expected the non-baselined advisory in the output, got:\n${dirty.out}`
    );
  } finally {
    writeFileSync(baselineFile, original);
  }
  const clean = run(['audit']);
  assert.equal(
    clean.code,
    0,
    `expected exit 0 with the full baseline restored, got ${clean.code}\n${clean.out}`
  );
});
