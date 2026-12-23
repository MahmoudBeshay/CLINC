# AGENTS.md — Clinic Management System (CMS)

Operating rules for AI coding agents and human contributors. Read this file **fully** before any
work in this repository.

## A. Project Overview

**What:** Web-based clinic management platform (Egypt) for one clinic with 2 branches: patient
registration, appointments, visits/clinical records, labs, prescriptions, billing, reports,
notifications, patient portal with chat. Role-based access for staff.

**Stage: Phase 2 complete (2026-12-23); Phase 2.5 (Security & Quality Gates) planned, approved, not yet implemented.** The monorepo, CI, and Phases 0–2 are built and on `main`; the next phase starts only after explicit human approval.

**Purpose:** learning + portfolio project, built to production-grade standards. **Fake/synthetic
data only** until a real go-live is planned. Do not assume the project is production-ready; do not
claim features, integrations, or infrastructure exist unless you have verified them in the repo.

**Source of truth (read in this order before feature work):**

1. `docs/10-roadmap.md` — current phase + its gate
2. `docs/01-prd.md` — requirements, non-goals
3. `docs/adr/README.md` — binding architecture decisions (ADR-0001…0010)
4. Relevant domain doc: `02-roles-permissions.md`, `03-workflows.md`, `04-architecture.md`,
   `05-data-model.md`, `06-api-design.md`, `07-threat-model.md`, `08-testing-strategy.md`,
   `09-devops.md`

**Constraints:**

- No unnecessary enterprise complexity. No microservices. No K8s/Terraform in MVP (ADR-0009).
- Formal compliance work (pen test, legal assessments, residency hosting) is deferred to go-live;
  responsible security practices are NOT deferred.
- Open items (TBD — never guess these): SMS gateway provider (Phase 1), payment gateway
  (Phase 4), VAT applicability (accountant), medical-record retention (lawyer).

## B. Engineering Principles

- MUST keep clean separation: controllers/guards → services → repositories/data access → database.
  Business logic never lives in route handlers.
- MUST follow the existing patterns before introducing new ones. If no pattern exists, pick the
  simplest that fits and say so in the change summary.
- SHOULD apply SOLID where it earns its keep; MUST NOT create abstractions, interfaces, or config
  options that a single consumer doesn't need yet.
- MUST handle errors explicitly: typed domain errors → mapped HTTP errors per `docs/06-api-design.md`
  (`{ error: { code, message, details } }`). No swallowed exceptions, no leaked stack traces.
- MUST name things after the domain (e.g. `appointmentService.claimSlot`, not `handlePost2`).
- MUST make small, focused changes. Unrelated refactors go in a separate change.
- MUST NOT do premature optimization. Profile first; the scale targets are in `docs/01-prd.md` NFRs.
- TypeScript `strict` everywhere. No `any` without a comment saying why.

## C. Architecture Rules

Binding decisions live in `docs/adr/README.md`. MUST NOT reverse an ADR silently — propose a new
ADR and get approval first.

- **Monorepo layout** (created in Phase 0): `apps/web` (Next.js; `/staff` and `/patient` portals),
  `apps/api` (NestJS), `packages/shared` (shared types). One language: TypeScript.
- **API:** REST + OpenAPI generated from the NestJS app; base `/api/v1`. No GraphQL (ADR-0004).
  Branch scoping is injected server-side from the session — clients MUST NOT send `branch_id`.
- **Multi-branch:** `branch_id` on operational tables; **patients are global** (ADR-0003). Every
  query for a branch-scoped entity MUST go through the shared repository helper that applies scope.
- **Auth (ADR-0005):** staff = email/phone + password (Argon2id) → JWT access (15 min) + rotating
  refresh (7 days, reuse detection); TOTP 2FA for admin roles. Patients = phone + SMS OTP. Tokens
  carry a `type` claim; guards MUST reject mismatched portal types.
- **Jobs (ADR-0006):** Postgres `job` table + cron in the api process. No Redis/BullMQ until a
  documented need exists (Phase 2+).
- **Realtime (ADR-0007):** WebSockets served by the same NestJS process; messages persisted to
  Postgres before fan-out.
- **Files (ADR-0008):** S3-compatible storage (MinIO dev, R2 prod). Private buckets, short-lived
  presigned URLs. File bytes MUST NOT live in the app volume or the database.
- **Config:** environment variables via `.env` (git-ignored) loaded centrally per app. Every
  variable documented in a `.env.example` (Phase 0). No hardcoded URLs/keys/regions.
- **Frontend:** Next.js app router; shared i18n (AR/EN, RTL-first) in `packages/shared` or web
  package; portal code isolated under `/staff` and `/patient` with separate route guards.

## D. Healthcare Domain Rules

- **Authorization is per-record, not just per-endpoint:** a patient token MUST only ever reach the
  caller's own records (enforced by a shared "self-scope" guard, not per-route checks).
- **Auditability:** every create/update/delete on clinical data, invoice void/refund, role change,
  login (success and failure), and **staff access to a patient's record** MUST write an
  `audit_log` row. `audit_log` is append-only; the app DB role has INSERT only.
- **No PHI in logs, URLs, or error messages.** Structured logging (pino) with a redaction rule for
  known PHI fields; a test MUST assert PHI never appears in captured logs.
- **Immutability (ADR-0010):** a `completed` visit is locked — edits MUST be rejected; corrections
  are new attributed `clinical_note` rows. No hard delete of clinical data for any role;
  deactivation hides and preserves.
- **Validation:** medical and administrative inputs validated at the boundary (zod or equivalent,
  shared with the frontend where possible). Dates as timestamptz; money as `numeric`; slot times
  within doctor schedule.
- **Clinical vs administrative:** visits/diagnoses/prescriptions/labs are clinical (locked,
  audited, append-only in practice); appointments/invoices/staff are administrative (normal CRUD
  with void-not-delete for invoices). Keep them in separate modules.
- **The system MUST NOT generate diagnoses, treatment recommendations, or drug-interaction advice.**
  It records what humans decide. The chat auto-reply MUST steer clinical questions to the front
  desk (no automated medical answers).

## E. Security Standards

Follow `docs/07-threat-model.md`; release gate is OWASP ASVS Level 1 (checklist per phase).

- MUST: input validation everywhere; parameterized queries only (ORM/query builder — no string SQL);
  output encoding for any user content rendered in HTML; CSRF-safe (stateless bearer auth; same-site
  where cookies are ever used).
- MUST: rate-limit auth endpoints (OTP: 5/min/phone, 15/hour) and booking endpoints.
- MUST: least privilege — RBAC enforced in API guards (matrix in `docs/02-roles-permissions.md`),
  never UI-only. A programmatic role×endpoint sweep test MUST exist and pass.
- MUST: file uploads restricted (content-type allowlist, size cap, safe filenames), stored in object
  storage, served via presigned URLs.
- MUST: dependency audit (`npm audit` / SCA step) in CI; lockfile-only installs (`npm ci`).
- MUST: security scanning gates (Phase 2.5, design in `docs/09-devops.md` §Security scanning) —
  SAST (Semgrep, any finding fails), Trivy fs (deps + committed secrets, MEDIUM+ fails) on every PR;
  Trivy image scan + DAST (ZAP baseline) + k6 load smoke on `main`. Zero-tolerance: lint runs with
  `--max-warnings 0`. The only escape hatch is a versioned baseline (`.trivyignore`,
  `.semgrep-allowlist`, `infra/zap/README.md`) where **every entry carries a justification + tracker
  issue**; a new finding always fails the build. All scanner commands run through
  `scripts/security-gates.mjs` (Docker images) so local and CI are identical.
- MUST NOT commit: credentials, keys, tokens, real patient data — ever. `.env` is git-ignored;
  CI secrets live in the GitHub Actions secret store.
- MUST NOT log: passwords, OTP codes, token values, card numbers, national IDs, clinical content.

## F. Database & Data Management

- **Schema:** PostgreSQL only (ADR-0002); design in `docs/05-data-model.md`. UUID PKs;
  `created_at`/`updated_at` on all tables; timestamptz; `numeric` for money.
- **Migrations:** forward-only, one reviewed file per change, generated from the ORM (Prisma or
  TypeORM — choice made in Phase 0, recorded as ADR). Migrations MUST run in CI before deploy and
  fail the pipeline on error.
- **Destructive changes** (DROP, column removal, data rewrites, history changes) MUST NOT be made
  without explicit human approval and a fresh backup.
- **Transactions:** money operations (payments, invoice state) and slot claiming MUST be
  transactional. Slot claim relies on the unique partial index on
  `appointment(doctor_id, slot_start)` for in-flight statuses — keep that guarantee.
- **Indexing:** add indexes with the query that needs them; document hot queries in PRs.
- **Development data:** synthetic/fake data only (seed script). Real PHI MUST NOT appear in any
  environment, log, screenshot, or test fixture.

## G. Testing Strategy

Follow `docs/08-testing-strategy.md`. For every feature, in this order:

1. Define expected behavior (cite the requirement/doc).
2. Write or update tests.
3. Implement.
4. Run the relevant tests.
5. Report results honestly — **never claim a test passed that was not executed.**

- **Unit (Vitest):** scheduling/slot logic, billing totals/tax/discount, state machines, OTP rules,
  RBAC policies. High coverage required on money + scheduling code.
- **API/integration (supertest + real Postgres testcontainer):** every endpoint incl. auth failures;
  cross-branch isolation (branch A gets 404/403 on branch B); patient self-scoping;
  lock-after-complete; concurrent-booking race (N parallel → exactly one 201); audit-row assertions.
- **E2E (Playwright):** core loops only (book → visit → bill; chat round-trip). First three loops
  (patient, receptionist, doctor) in Phase 2.5; billing + chat loops in Phase 3 with their features.
- **Security tests:** RBAC matrix sweep; PHI-in-logs assertion; SAST/DAST/Trivy gates (Phase 2.5 —
  see §E and `docs/09-devops.md`).
- **Ops:** restore-drill script (backup → fresh Postgres → checksum compare); k6 load smoke
  (availability p95 < 300 ms).
- Every MVP acceptance criterion (`docs/10-roadmap.md` §4) maps to at least one automated test.

## H. DevOps & MLOps

Follow `docs/09-devops.md`. Current state: `ci.yml` runs typecheck → lint → tests → build against a
Postgres service; Phase 2.5 adds the security gates (below).

- **CI/CD:** GitHub Actions. PRs: typecheck → lint (`--max-warnings 0`) → unit → API/integration →
  build **+** security gates (npm audit, Semgrep SAST, Trivy fs/secrets). `main`: + `verify` job →
  build images → Trivy image scan → E2E → DAST (ZAP baseline) → k6 load smoke → (auto-deploy staging
  once the VPS exists). `v*` tag: manual approval → prod. Nothing reaches prod without a green
  pipeline.
- **Containers:** multi-stage Dockerfiles, non-root runtime user, images tagged by git SHA.
  Compose per environment (dev: api, web, postgres, minio; staging/prod: + Caddy).
- **Rollback:** redeploy the previous SHA tag (documented, one command).
- **Observability:** pino structured JSON logs; `/health` and `/metrics` (Prometheus format);
  Sentry (web+api) with PII scrubber; alerts for disk >80 %, DB down, job-queue age, SMS failures.
- **Backups:** daily encrypted `pg_dump` + weekly basebackup to object storage; monthly restore drill.
- **MUST NOT** introduce Kubernetes, Terraform, Redis, or new infrastructure until a documented
  Phase-2 need justifies it (ADR + approval).
- There is no ML workload; "MLOps" standards do not apply until one exists — don't add tooling for
  a hypothetical model.

## I. AI Agent Operating Rules

1. MUST read this file, the current phase in `docs/10-roadmap.md`, and relevant ADRs before starting.
2. MUST inspect the actual source before assuming behavior. If the repo is empty of code (current
   state), say so instead of inventing "existing patterns."
3. MUST match existing conventions before introducing new patterns; new patterns require a one-line
   justification in the change summary.
4. SHOULD ask when an important decision is ambiguous; MUST ask before changing anything that
   contradicts `docs/` (that is a design change, not a code change).
5. MUST propose a short plan before substantial implementation (files to touch, approach, tests).
6. MUST work in small, reviewable increments; one logical change per commit.
7. MUST NOT make unrelated changes, drive-by refactors, or dependency upgrades in a feature change.
8. MUST NOT silently reverse an ADR or design decision — write a counter-ADR and get approval.
9. MUST NOT overwrite or revert user work; if a conflict is found, stop and report.
10. MUST report at the end: files changed, commands run, tests executed (with results), and known
    limitations or deferred items. "It should work" is not a valid claim — show the evidence.
11. MUST NOT claim work done until the security & quality gates are green: local fast gates pass
    (`npm run lint` with zero warnings, `npm run audit`, `npm run scan:sast`, `npm run scan:trivy:fs`,
    full test suite, typecheck) **and** the CI run for the change is green including the DAST gate
    (Phase 2.5, `docs/09-devops.md`). A red or missing gate means the work is not done — fix or report
    the blocker, never declare done over it.
12. Before running any project command, MUST check `package.json` / compose files for the actual
    script. **Do not invent commands.**

## J. Tool Responsibilities

These tools are **not** auto-synced — invoke explicitly and verify output.

- **Grill Me** — requirements discovery and decision interviews. The original interview is recorded
  in `docs/INTERVIEW-RESULTS.md`. Use Grill Me (record decisions) whenever a new requirement or
  ambiguity arises instead of guessing; append resulting decisions to the relevant `docs/` file.

#### Obsidian (curated documentation — hand-maintained)

- Vault `Obsidian Vault`, folder `Clinic Management System/` (Home, Product Requirements,
  Architecture, Database Design, API Design, Security, DevOps and CI-CD, ADRs, Graph Snapshot).
- These notes are **summaries for the human, not the source of truth** — the repo `docs/` is.
- MUST read a vault note before modifying it; prefer **append** over overwrite. Never clobber
  hand-written content.
- When `docs/` changes (architecture or requirements), update the matching vault note in the same
  change: append a short "Updated" entry, keep the summary accurate. Do NOT copy full doc content
  into the vault (summaries + source pointers only).

#### Graphify (codebase relationship/dependency analysis — generated)

- **Source of relationship analysis.** For "what touches X / who calls Y / how does feature Z span
  files" questions, query the graph (`graphify query`, `callers`, `chain`, `explain`) BEFORE raw
  grep, once `graphify-out/graph.json` exists. Use plain grep for literal strings/comments.
- `graphify-out/` is the **dedicated generated directory** in the repo: git-ignored, never
  hand-edited, fully regenerable.
- **Regeneration triggers** (reassess after significant code changes, don't auto-run):
  - After merging a feature: `graphify --update` (incremental).
  - After deletions/restructuring: full rebuild with `--force`.
  - When the vault export is stale: `graphify export obsidian --dir "<vault>\\Clinic Management System\\_graphify"`.
- **Never treat generated output as authoritative documentation** — verify cited findings against
  the actual source before stating them as fact. Citations in the vault carry a date.

#### Graph × Obsidian link conventions

- `_graphify/` subfolder in the vault = generated node notes (one per graph node). **Never edit;
  regenerate wholesale** after each graph rebuild.
- Curated vault notes link into `_graphify/` with wikilinks; findings are cited in `Graph
Snapshot.md` (dated digest: god nodes, surprising connections, suggested questions) — that note
  is the only place graph findings live in the vault, to avoid duplication.
- No automatic synchronization between the repo and the vault. The two flows above (code change →
  graph refresh; design change → vault notes refresh) are the only sync points.

## K. Documentation Standards

- Maintain: `README.md` (setup — created in Phase 0), `docs/` (design), `docs/adr/README.md`
  (ADRs), `.env.example` per app, `docs/10-roadmap.md` (phase status).
- MUST update the relevant `docs/` file and ADRs in the same change when implementation deviates
  from or extends the design; a design doc that contradicts the code is a bug.
- MUST update the Obsidian summaries when design docs change (see §J).
- API docs: the OpenAPI spec generated from the API is the documentation — keep decorators current.
- Doc style: match the existing `docs/` style (Markdown, Mermaid diagrams, terse tables).

## L. Git & Collaboration Rules

- **Branch naming:** `feature/<short-slug>`, `fix/<short-slug>`, `chore/<short-slug>`.
- **Commits:** conventional style (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, `refactor:`),
  imperative mood, one logical change per commit.
- **PRs/changes:** small; description cites the requirement (doc + section), lists tests run, and
  flags any design-doc updates.
- **Review:** self-review the diff before finishing; run the full relevant test set.
- **Conflicts:** stop and report — do not auto-resolve conflicts that touch design, schema, or auth.
- **MUST NOT without explicit approval:** force-push, delete branches, rewrite shared history,
  push directly to `main` (when protected), destructive DB operations, publishing images to a
  production registry.

## M. Definition of Done

A task is done only when **all** hold:

- [ ] The requirement (cited from `docs/`) is satisfied.
- [ ] Code follows this file and existing conventions; no `any`/TODO debt without a tracker note.
- [ ] Tests written/updated and **executed** — results reported honestly.
- [ ] Security & quality gates green: local fast gates (typecheck, lint 0 warnings, full tests,
      Semgrep, Trivy fs) **and** CI green including DAST (§I.11) — evidence shown in the report.
- [ ] No PHI in logs/fixtures; audit rows written for sensitive operations; RBAC respected.
- [ ] No destructive or unapproved data/infra changes.
- [ ] Relevant docs (and Obsidian summaries for design changes) updated.
- [ ] No unrelated changes; commit(s) small and well-described.
- [ ] Report delivered: files changed, commands run, tests + results, known limitations, open questions.

## Verification Notes (state of repo when this file was written)

- Repo contains: `docs/` (approved design), `.pi/grill-me/state.json`, this file. **No code.**
- No `package.json`, CI, Docker, or tooling exists yet — all such references in this file describe
  the approved design for Phase 0, not current reality.
- TBDs: ORM choice (Prisma vs TypeORM — decide in Phase 0, record as ADR), SMS gateway provider,
  payment gateway, lint/format tooling specifics (decide in Phase 0), staging/prod VPS selection.
