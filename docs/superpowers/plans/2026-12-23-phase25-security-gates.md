# Phase 2.5 — Security & Quality Gates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every merge and every agent "done" claim is backed by green automated gates: ESLint zero-warnings, SCA (npm audit), SAST (Semgrep), Trivy (fs+secrets on PR, images on main), E2E (Playwright core loops), k6 load smoke, and DAST (ZAP baseline) — zero findings outside a versioned, justified baseline.

**Architecture:** One Node wrapper (`scripts/security-gates.mjs`) spawns the scanner Docker images so local (Windows) and CI (ubuntu) run identical commands. CI splits fast gates (lint/audit/semgrep/trivy-fs) onto every PR and a heavy `verify` job (build images → trivy image → boot stack → E2E → DAST → k6) onto `main`. The agent done-gate = local fast gates pass + CI run green including DAST.

**Tech Stack:** Docker (semgrep, trivy, ZAP, k6 images — no local binaries), Semgrep CLI `--config auto`, Trivy fs/image/secret scanners, OWASP ZAP `zap-baseline.py` (OpenAPI-driven users), Playwright (chromium), k6, @nestjs/swagger (OpenAPI spec — approved design artifact, ADR-0004/docs 04, never shipped).

**Spec:** `docs/INTERVIEW-2026-12-23-phase25-security-gates.md` (approved 2026-12-23, all 10 decisions). Design docs updated in the same change: AGENTS.md §E/G/H/I/M, docs/08, docs/09, docs/10 (Phase 2.5 section).

## Global Constraints

- **Zero-tolerance policy (docs 09 "Security scanning"):** ESLint `--max-warnings 0`; Semgrep any finding fails; Trivy blocks MEDIUM+ (LOW/INFO reported non-blocking — severity scope fixed in docs 09); npm audit `--audit-level=moderate`. Baseline files (`.trivyignore`, `.semgrep-allowlist`) are version-controlled; **every entry needs a trailing `# <justification> #<issue>` comment** — an unjustified baseline entry is a review rejection.
- **Scanners run via Docker** (local env has no trivy/semgrep/zap/k6 binaries; Docker 29.x present). All scanner invocations go through `scripts/security-gates.mjs` — no ad-hoc docker commands in tasks.
- **No PHI in scanner configs, baselines, CI logs, or reports.** `.env` (gitignored local secrets) is excluded from secret scans; `.env.example` placeholder hits are baselined with justification, not deleted.
- **E2E determinism:** `workers: 1`, `retries: 1`, a distinct seeded phone per spec, `npm run db:reset` before every run. OTP rate limit is 5/min/phone — parallel workers on one phone = 429 flake.
- **Local vitest:** `npx vitest run --pool=forks --poolOptions.forks.singleFork` (known IPC flake in this environment).
- **Dependency rule:** no new runtime deps in `apps/api` **except** `@nestjs/swagger` (Task 4 — design artifact per ADR-0004); `@playwright/test` lands in the `e2e` workspace devDeps only.
- Existing conventions: TS strict, no `any`, error shape `{ error: { code, message } }`, no new patterns without a one-line justification.
- Every task gate: full API test suite + `npm run typecheck` clean **before commit** (plus the task's own verification steps).
- **Known-scope note (ruling, 2026-12-23):** docs 08 designs 5 E2E loops; the billing and chat loops test features that do not exist yet (Phase 3). Phase 2.5 ships the 3 implementable loops (patient, receptionist, doctor-clinical); billing + chat loops are written in Phase 3 when those features land. Reflected in docs 08/10 in the docs change.

## Review Focus

1. **A lint warning in new code** — the gate must fail the build, not just print a warning; `--max-warnings 0` must actually be in effect on the script CI runs. → pinned in Task 1 (temp-file-with-warning check).
2. **A real secret committed by mistake** — Trivy secret scan must fail the PR before merge, and the `.env` exclusion must not be so broad it also skips committed files. → pinned in Task 2 (fake-AWS-key fixture test + `.env.example` still scanned).
3. **E2E loops colliding on shared seed data or OTP rate limits** — parallel workers or a reused phone → flaky 429 / slot contention. → pinned in Task 5/6 (config pins workers=1; specs use distinct seeded phones; reset before run).
4. **DAST user token expires mid-scan** — access tokens live 15 min, a ZAP baseline run takes ~15–20 min; a stale bearer yields a wall of false 401s. → pinned in Task 8 (dast script mints a fresh token immediately before the scan; scan budget ≤ 20 min).
5. **k6 p95 threshold flaky on shared CI runners** — availability p95 < 300 ms (docs 08) on a noisy GitHub runner. → pinned in Task 7 (CI note; threshold change only with a documented justification if it flakes twice).

---

### Task 1: ESLint zero-warnings gate

**Files:**
- Modify: `package.json` (root `lint` script)
- Modify: whatever source files currently produce warnings (repo-wide)

**Interfaces:**
- Consumes: existing ESLint 9 flat config (`eslint.config.js`).
- Produces: `npm run lint` exits non-zero on **any** warning — relied on by CI (Task 9) and the agent done-gate.

- [ ] **Step 1: Inventory current warnings**

Run: `npm run lint`
Expected: a list of `warning` lines (config has `no-explicit-any: warn`, `no-unused-vars: warn`) — or none. Record the count.

- [ ] **Step 2: Fix every warning in source**

Remove unused vars (or `_`-prefix per existing rule config), replace `any` with real types or a `// any: <reason>` comment per AGENTS.md §B. No behavior changes — if a "fix" would change behavior, leave a tracker note and flag in the change summary instead.

- [ ] **Step 3: Flip the gate**

Modify root `package.json`: `"lint": "eslint . --max-warnings=0"`.

- [ ] **Step 4: Verify the gate actually fires**

Run: `npm run lint` → Expected: exit 0.
Then: create a temp file `tmp-lint-probe.ts` containing `const x: any = 1; console.log(x);` at repo root, run `npm run lint` → Expected: **exit 1** listing the probe file. Delete the probe, run `npm run lint` again → exit 0. (This pins Review Focus #1 — the flag must be on the exact script CI runs.)

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "chore: zero-warning lint gate (--max-warnings 0), fix all existing warnings"
```

---

### Task 2: Security-gate runner + SCA + SAST + Trivy fs/secrets

**Files:**
- Create: `scripts/security-gates.mjs` (subcommand dispatcher + docker-spawn helper)
- Create: `.trivyignore` (header comment only, initially empty)
- Create: `.semgrep-allowlist` (header comment only, initially empty)
- Modify: `package.json` (root scripts: `audit`, `scan:sast`, `scan:trivy:fs`)

**Interfaces:**
- Consumes: Docker (installed); repo layout (root build context, `package-lock.json` for lockfile vulns).
- Produces (relied on by Tasks 7, 8, 9):
  - `node scripts/security-gates.mjs <cmd>` where `cmd ∈ {sast, trivy-fs, trivy-image, dast, load}`; exits non-zero on any blocking finding, non-zero on scanner failure. `trivy-image <image...>` scans built tags (used by CI in Task 9); `dast`/`load` require a booted stack (implemented in Tasks 8/7 respectively — this task adds only the dispatcher + `sast`/`trivy-fs`, other subcommands are stubs that exit 2 with "not implemented yet" until their task).
  - Root scripts: `"audit": "npm audit --audit-level=moderate"`, `"scan:sast": "node scripts/security-gates.mjs sast"`, `"scan:trivy:fs": "node scripts/security-gates.mjs trivy-fs"`.

- [ ] **Step 1: Write the runner skeleton + fixture test**

`scripts/security-gates.mjs`: parses argv subcommand, resolves repo root from `import.meta.url`, spawns `docker run --rm` with `-v <root>:/repo -w /repo` (POSIX mount — Docker normalizes Windows host paths automatically), streams stdout/stderr, propagates exit code. `sast` = `semgrep/semgrep:latest semgrep scan --config auto --error` over `src` dirs (exclude `node_modules`, `dist`, `.next`, `graphify-out`, `e2e/reports`; apply `--exclude-rule` flags built from `.semgrep-allowlist` lines). `trivy-fs` = `aquasec/trivy:latest fs /repo --scanners vuln,secret --severity MEDIUM --exit-code 1 --ignorefile /repo/.trivyignore --skip-dirs node_modules,graphify-out --exclude /repo/.env` (scans lockfile vulns + committed secrets; `.env` excluded per Global Constraints, `.env.example` still scanned).
Write a plain Node test `scripts/security-gates.test.mjs` (run via `node --test`): (a) `trivy-fs` exits 1 when a temp file `fixtures/leak.txt` containing a fake AWS key (`AKIAIOSFODNN7EXAMPLE` pattern) exists in the repo, exits 0 after deleting it; (b) an unknown subcommand exits 2.

- [ ] **Step 2: Run fixture test — expect red on unimplemented behavior**

Run: `node --test scripts/security-gates.test.mjs`
Expected: FAIL (skeleton not yet wired / docker not yet called) — confirms the test exercises the dispatcher.

- [ ] **Step 3: Implement dispatcher + sast + trivy-fs subcommands**

Per Step 1 spec. Add root scripts. Baseline files: create with a header comment block explaining the justification+issue format.

- [ ] **Step 4: First real runs — fix or baseline**

Run: `npm run audit`, `npm run scan:sast`, `npm run scan:trivy:fs`.
For each finding: prefer a real fix (dependency bump within semver range, code change). Only if unfixable now: add a baseline entry with `# <justification> #<issue>` and a tracker note in the change summary. Re-run until all three exit 0. (Finding volume is unknown until first run — that is expected; the baseline stays small and justified, not a blanket ignore.)

- [ ] **Step 5: Re-run fixture test + full gate, commit**

Run: `node --test scripts/security-gates.test.mjs` → PASS. `npm run audit && npm run scan:sast && npm run scan:trivy:fs` → exit 0. Full API suite + typecheck → clean.

```bash
git add -A
git commit -m "feat: security gate runner + SCA/SAST/Trivy(fs,secrets) with versioned baselines"
```

---

### Task 3: Deterministic DB reset (`db:reset`)

**Files:**
- Modify: `apps/api/prisma/seed.ts` (add reset mode) or create `apps/api/prisma/reset.ts`
- Modify: `apps/api/package.json` (script), root `package.json` (`"db:reset"`)
- Test: `apps/api/test/seed-reset.test.ts` (new)

**Interfaces:**
- Consumes: existing seed (`prisma:seed`), `cms`/`cms_test` databases, `db-setup.mjs` patterns.
- Produces: `npm run db:reset` → truncate all operational tables (FK-safe order, keep nothing) then re-run the idempotent seed; deterministic row counts. Relied on by E2E (Task 5/6) and CI verify (Task 9).

- [ ] **Step 1: Write the failing test**

`apps/api/test/seed-reset.test.ts`: run the reset function twice against `cms_test`; assert key deterministic row counts (e.g. branches=2, seeded staff count N, lab catalog count M — read the actual numbers from seed.ts and pin them) and that a row inserted between resets (e.g. a scratch appointment) is gone after the second reset.

- [ ] **Step 2: Run test — expect fail**

Run: `npx vitest run test/seed-reset.test.ts --pool=forks --poolOptions.forks.singleFork` (from `apps/api`)
Expected: FAIL (reset function does not exist).

- [ ] **Step 3: Implement reset**

Truncate in FK-safe order (children first; `TRUNCATE ... CASCADE` from a single superuser connection is acceptable here — dev/test tooling only, document the ruling in a comment), then invoke the existing seed. Wire `db:reset` scripts (api workspace + root).

- [ ] **Step 4: Verify**

Run the task test → PASS. Manually: `npm run db:reset` against the dev `cms` DB twice → identical row counts via `psql` (spot-check branches/staff/patients). Full suite + typecheck clean.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(api): deterministic db:reset (truncate + reseed) for E2E/CI"
```

---

### Task 4: OpenAPI spec endpoint (design artifact gap)

**Files:**
- Modify: `apps/api/package.json` (add `@nestjs/swagger` dependency)
- Modify: `apps/api/src/main.ts` (build + serve document)
- Test: `apps/api/test/openapi.test.ts` (new)

**Interfaces:**
- Consumes: running Nest app (test app helper `createTestApp()`).
- Produces: `GET /api/v1/openapi.json` → public (no guard) OpenAPI 3 JSON document of all API routes with bearer-auth security scheme. Relied on by ZAP (Task 8) and docs 09 CI artifact ("OpenAPI spec diff").

- [ ] **Step 1: Write the failing test**

`apps/api/test/openapi.test.ts`: `GET /api/v1/openapi.json` → 200, `Content-Type: application/json`, body has `openapi: '3.*'`, `info.title`, `paths` includes `/api/v1/auth/staff/login` and `/api/v1/patients`, and the document parses (structural check only — no external validator dependency).

- [ ] **Step 2: Run test — expect fail**

Expected: 404/405 (route does not exist).

- [ ] **Step 3: Implement**

`npm i -w @cms/api @nestjs/swagger` (this is the one approved dependency exception — ADR-0004/docs 04 mandate "OpenAPI generated from the NestJS app"). In `main.ts`: `DocumentBuilder` (title `CMS API`, version `1.0`, `addBearerAuth()`) → `SwaggerModule.createDocument(app, config)` → serve the JSON via `app.getHttpAdapter().get('/api/v1/openapi.json', ...)` (JSON-only, no Swagger UI — no extra surface). No DTO-level @Api decorators in this task (class-validator decorators give reasonable schemas; decorator sweep is a Phase-3 nicety — note it in the change summary).

- [ ] **Step 4: Verify**

Task test → PASS. `curl` against the dev API: `GET /api/v1/openapi.json` → 200 valid JSON. Full suite + typecheck clean.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(api): public OpenAPI spec at /api/v1/openapi.json (ADR-0004 artifact)"
```

---

### Task 5: E2E scaffold + patient loop

**Files:**
- Create: `e2e/package.json` (workspace `@cms/e2e`, devDep `@playwright/test`), `e2e/tsconfig.json`
- Create: `e2e/playwright.config.ts`
- Create: `e2e/helpers/auth.ts`
- Create: `e2e/specs/patient-loop.spec.ts`
- Modify: root `package.json` (workspaces += `"e2e"`, script `"e2e": "npm run test:e2e -w @cms/e2e"`)

**Interfaces:**
- Consumes: booted dev stack (web :3000, api :3001, seeded via `npm run db:reset`); seeded dev patient `+201002000001`; `DEV_OTP=123456`; public catalog endpoints (branch/doctor/date availability).
- Produces: Playwright project with **pinned determinism config**: `workers: 1`, `retries: 1`, `testDir: 'specs'`, `use: { baseURL: 'http://localhost:3000', trace: 'on-first-retry' }`; `e2e/helpers/auth.ts` exports `staffLogin(role) → { token, ... }` and `patientLogin(phone, code) → token` (API-level, for in-spec assertions) + UI login flow helpers. Relied on by Task 6 (loops) and Task 9 (CI).

- [ ] **Step 1: Scaffold**

Create workspace + config + helpers. Install: `npm i -w @cms/e2e -D @playwright/test` + `npx playwright install chromium` (one-time; document in README "Security gates" section — README gets a short gates section listing every `npm run scan:*`/`e2e`/`load`/`dast` command and its Docker prerequisite).

- [ ] **Step 2: Write the failing spec — patient loop (docs 08 loop 1)**

`e2e/specs/patient-loop.spec.ts`, phone `+201002000001`: UI OTP login (request code → enter `123456`) → profile visible → pick branch/doctor/date from the catalog UI → book a slot → appointment appears in history → cancel it within the 24h rule → history shows cancelled. Assert via UI text/state; use the API helper only to fetch a concrete bookable slot (availability) so the UI steps have a real target.

- [ ] **Step 3: Run — expect fail**

Run: `docker compose up -d && npm run db:reset && npm run e2e`
Expected: FAIL (spec assertions / not yet passing).

- [ ] **Step 4: Iterate until green**

Make the loop pass against the real stack (UI selectors per the existing patient-portal screens). If a genuine app bug blocks the loop, stop and report it (do not weaken assertions to pass — this is the gate's whole value).

- [ ] **Step 5: Verify determinism + commit**

Run `npm run db:reset && npm run e2e` twice back-to-back → both green (pins reset-before-run + no state leak). Full API suite + typecheck clean.

```bash
git add -A
git commit -m "feat(e2e): Playwright scaffold + patient core loop (book→history→cancel)"
```

---

### Task 6: E2E receptionist + doctor loops

**Files:**
- Create: `e2e/specs/receptionist-loop.spec.ts`
- Create: `e2e/specs/doctor-loop.spec.ts`

**Interfaces:**
- Consumes: Task 5 scaffold/helpers; seeded staff — REC `+201001000004` / `Dev-Only-Password-123!` (read the actual seeded credentials from `seed.ts`; do not trust this line blindly) plus the seeded doctor for that branch.
- Produces: full 3-loop E2E suite. Loop specs use **distinct seeded phones** per spec (patient loop owns `+201002000001`; receptionist/doctor loops register/use their own fixture patients) — no shared fixtures between specs (Review Focus #3).

- [ ] **Step 1: Write receptionist loop (docs 08 loop 2)**

REC UI login → register a new patient (unique fixture phone, e.g. `+201555000001`) → book an appointment for them (pick a real available slot via the availability API helper) → check it in.

- [ ] **Step 2: Write doctor loop (docs 08 loop 3, minus billing/chat)**

DOC UI login → open the check-in appointment (today-rows → visit screen) → enter vitals → clinical note → one diagnosis → save a 2-line prescription → **complete** the visit → verify the screen is now read-only (lock) → enter a lab result → assert (API helper, staff token) that a `notification` row with type `lab_result` exists for the patient.

- [ ] **Step 3: Run full suite — fix until green**

Run: `npm run db:reset && npm run e2e`
Expected: all 3 specs PASS. Same rule as Task 5: app bugs get reported, not assertion-weakened.

- [ ] **Step 4: Verify determinism + commit**

Two consecutive reset+run cycles green; full API suite + typecheck clean.

```bash
git add -A
git commit -m "feat(e2e): receptionist + doctor clinical core loops"
```

---

### Task 7: k6 load smoke

**Files:**
- Create: `e2e/load/smoke.js`
- Modify: `scripts/security-gates.mjs` (`load` subcommand)
- Modify: root `package.json` (`"load": "node scripts/security-gates.mjs load"`)

**Interfaces:**
- Consumes: booted stack; `staffLogin`-equivalent inside the script (k6 `setup()` posts `POST /api/v1/auth/staff/login` with a seeded REC to mint the bearer).
- Produces: `npm run load` → docker `ahmeto/k6` (or `ghcr.io/loadimpact/k6`) run of `e2e/load/smoke.js`; exits non-zero on threshold breach. CI uses the same subcommand (Task 9).

- [ ] **Step 1: Write the script (docs 08 §5 targets)**

`e2e/load/smoke.js`: constant 10 VUs, 60 s; target = availability endpoint (staff token, a real branch/doctor from seed); thresholds pinned from docs 08: `http_req_duration{endpoint:availability}: ['p(95)<300']`, `http_req_failed: ['rate<0.01']`, `checks: ['rate>0.99']`. `BASE_URL` env (default `http://localhost:3001`), no secrets in the script (token minted in `setup()`).

- [ ] **Step 2: Wire the `load` subcommand**

Replace the stub in `security-gates.mjs`: `docker run --rm -e BASE_URL -v <root>/e2e/load:/scripts:ro <k6 image> run /scripts/smoke.js`.

- [ ] **Step 3: Run locally against the dev stack — verify green**

Run: `docker compose up -d && npm run db:reset && npm run load`
Expected: exit 0, thresholds met (p95 availability < 300 ms). Record the observed p95 in the change summary.

- [ ] **Step 4: Full gate + commit**

Full API suite + typecheck clean.

```bash
git add -A
git commit -m "feat(load): k6 availability smoke, p95<300ms threshold (docs 08)"
```

---

### Task 8: DAST — ZAP baseline

**Files:**
- Create: `infra/zap/README.md` (scope, users, cadence, how to add a baseline entry)
- Create: `infra/zap/*.json` (ZAP context/user config as needed)
- Modify: `scripts/security-gates.mjs` (`dast` subcommand)
- Modify: root `package.json` (`"scan:dast": "node scripts/security-gates.mjs dast"`)

**Interfaces:**
- Consumes: booted stack; `GET /api/v1/openapi.json` (Task 4); seeded non-admin staff user (REC — no TOTP) and the dev patient OTP; Docker.
- Produces: `npm run scan:dast` → ZAP **baseline** scan (zap-baseline.py, low-noise profile), targets: API `http://localhost:3001` with OpenAPI spec + user contexts (staff bearer, patient bearer) and web `http://localhost:3000` (anonymous spider of public/login surfaces). Exits non-zero on any alert not justified in `infra/zap/README.md` baseline list. Report artifact → `e2e/reports/zap/` (git-ignored). CI runs the same subcommand on main (Task 9).

- [ ] **Step 1: Implement the `dast` subcommand**

Contract (pinned): fresh staff + patient tokens minted **immediately before** the scan (Review Focus #4); total scan budget ≤ 20 min (if a config makes baseline exceed that, tighten the context, don't lengthen the budget); ZAP config lives in `infra/zap/` (versioned, no PHI — usernames are the seeded dev identifiers, which is acceptable test fixture data, documented in the README).

- [ ] **Step 2: First run — fix or baseline**

Run: `docker compose up -d && npm run db:reset && npm run scan:dast`
Triage each alert: real issue → fix the app (e.g. missing security headers — that's the point of this phase); scanner noise → baseline entry in `infra/zap/README.md` with justification + issue. Re-run until exit 0.

- [ ] **Step 3: Verify + commit**

Second consecutive run green (deterministic seed state); full API suite + typecheck clean.

```bash
git add -A
git commit -m "feat(dast): ZAP baseline scan (API OpenAPI-driven + web) via gate runner"
```

---

### Task 9: CI restructure — PR gates + main verify job

**Files:**
- Modify: `.github/workflows/ci.yml`
- Modify: `.gitignore` (add `e2e/reports/`, `test-results/`)

**Interfaces:**
- Consumes: all root scripts from Tasks 1–8 (`lint`, `audit`, `scan:sast`, `scan:trivy:fs`, `test`, `typecheck`, `build`, `db:reset`, `e2e`, `load`, `scan:dast`), Dockerfiles (build context = repo root), `infra/postgres-init`.
- Produces: the enforced gate — PRs fail on any lint warning / SCA / SAST / Trivy-fs finding; `main` additionally fails on image findings, E2E, DAST, or load breach.

- [ ] **Step 1: PR jobs**

In `ci.yml` add three jobs alongside `ci` (all on `pull_request`):
- `sca`: checkout → setup-node 22 → `npm ci` → `npm run audit`
- `sast`: checkout → `semgrep/semgrep-action@v1` (config `auto`, fail on findings; `excludeRules` wired from `.semgrep-allowlist` via a small step, or run the runner: `npm run scan:sast` — prefer the runner for parity with local)
- `trivy-fs`: checkout → `npm run scan:trivy:fs`
All inherit the same install steps as `ci`.

- [ ] **Step 2: main `verify` job**

`on: push: branches: [main]`, `needs: ci`:
1. checkout, setup-node 22, `npm ci`, build shared, prisma generate
2. `docker build -t cms-api:ci -f apps/api/Dockerfile .` and `docker build --build-arg NEXT_PUBLIC_API_URL=http://localhost:3001/api/v1 -t cms-web:ci -f apps/web/Dockerfile .`
3. `node scripts/security-gates.mjs trivy-image cms-api:ci cms-web:ci` (implement `trivy-image` subcommand here: `trivy image --severity MEDIUM --exit-code 1 --ignorefile` per image)
4. `postgres:16` service (same as `ci`) → `docker run -d` cms-api:ci against it (env per compose: `DATABASE_URL=postgresql://cms_app:cms_app@localhost:5432/cms` after creating the role/db via `infra/postgres-init` equivalent, or reuse `docker compose up -d --build` — pick one, note the choice)
5. `npm run db:reset` (pointed at the CI DB) → `npx playwright install --with-deps chromium` → `npm run e2e`
6. `npm run scan:dast` → `npm run load`

- [ ] **Step 3: Validate the workflow**

Run: `npx actionlint .github/workflows/ci.yml` → Expected: 0 errors.

- [ ] **Step 4: Prove the PR jobs on a test branch**

Push the branch → open/update a PR → wait for `sca`, `sast`, `trivy-fs` (and `ci`) → all green. (The `verify` job runs on main at merge — its first real run is the phase gate in Task 10.)

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "ci: PR security gates (sca/sast/trivy-fs) + main verify job (image scan, e2e, dast, load)"
```

---

### Task 10: Phase gate + status

**Files:**
- Modify: `docs/10-roadmap.md` (Phase 2.5 status → COMPLETE with gate evidence, matching the Phase 0–2 style)
- Modify: `docs/07-threat-model.md` (ASVS L1 checklist re-run status line)
- Obsidian vault: append "Updated (Phase 2.5)" entries (Home, DevOps and CI-CD)

**Interfaces:**
- Consumes: everything. Produces: the closed loop — the done-gate the plan enforces is itself verified.

- [ ] **Step 1: Clean-slate local verification (all of it, one report)**

Run, in order, after `docker compose down -v && docker compose up -d && npm run db:reset`:
`npm run lint` · `npm run audit` · `npm run scan:sast` · `npm run scan:trivy:fs` · `npm run typecheck` · `npm run test` · `npm run build` · `npm run e2e` · `npm run load` · `npm run scan:dast`
Expected: every command exit 0. Capture the full output.

- [ ] **Step 2: CI proof**

Branch PR green (all 4 jobs) → merge per normal flow → `main` `verify` job green (first real DAST/E2E/image-scan run on main). If `verify` fails on main, this task is not done — fix and re-verify.

- [ ] **Step 3: ASVS L1 re-run**

Walk the ASVS L1 checklist in `docs/07-threat-model.md` with the new gates in place; update its status line (checklist re-run each phase is the doc-07 rule). Any open item goes into the checklist's open-items list, not deleted.

- [ ] **Step 4: Docs + graph, commit**

Roadmap Phase 2.5 → COMPLETE (gate evidence summary in the phase block); Obsidian appends; `graphify update .` (docs + tooling changed).

```bash
git add -A
git commit -m "docs: Phase 2.5 complete — security & quality gates verified end-to-end"
```

## Execution deviations (recorded, approved in ledger)

- **Task 2 (trivy-fs, two passes):** trivy 0.77 `fs --scanners vuln,secret --severity MEDIUM` silently
  suppresses ALL secret findings (verified empirically), so `trivy-fs` runs two passes — vuln pass with
  `--severity MEDIUM`, secret pass without severity — and fails on either. Contract unchanged (exit 1 on
  any MEDIUM+ vuln or any secret).
- **Task 2 (fixture key):** trivy ignores AWS's documented example key `AKIAIOSFODNN7EXAMPLE`; the
  fixture test uses a synthetic AKIA-pattern key (not a real credential).
- **Task 2 (SCA baseline):** `npm audit` cannot reach exit 0 in-task — 11 moderate+ advisories whose
  fixes require major bumps (vitest 3→5/tinypool, zod 3→4, @nestjs/cli 11→12) or upstream prisma changes
  (forbidden here). The runner gained an `audit` subcommand (`node <npm-cli.js> audit --json
  --audit-level=moderate`), root script `audit` points at it, and `.sca-baseline` carries the accepted
  advisory IDs (`# justification #issue`; issues to be filed → `#tbd`). Consumer interface unchanged.
- **Task 2 (postcss override):** `overrides.postcss ^8.5.23` kept — in-range 8.x bump clearing a real
  moderate+ advisory (evidence in task-2 report §5).
