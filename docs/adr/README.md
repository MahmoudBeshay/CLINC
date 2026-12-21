# Architecture Decision Records

Format: Context → Decision → Consequences. All decisions are MVP-scoped with a stated upgrade path.

## ADR-0001 — TypeScript end-to-end (Next.js + NestJS)

**Context:** One team (you + me), two portals, a REST API, and a goal of deep single-language skill.
**Decision:** TypeScript across frontend (Next.js) and backend (NestJS); shared types in `packages/shared`.
**Consequences:** (+) one language, typed API contract shared both ways, best hiring market in the
region, rich ecosystem. (−) Node's single-threaded model — fine at this scale; CPU-heavy work (PDF)
is offloadable later. Rejected: Python/Django (2 languages, heavier ORM), .NET (2 languages unless
Blazor), Laravel/PHP (DX gap with TS frontend).

## ADR-0002 — PostgreSQL as the single datastore

**Context:** Relational clinical + billing data, transactions, one backup story.
**Decision:** PostgreSQL only. JSONB for flexible fields (vitals, payloads). No NoSQL.
**Consequences:** (+) strong transactions for slot claims and money, mature tooling, one backup/restore
drill. (−) not for high-write time-series — irrelevant here. Chat/audit are relational and benefit.

## ADR-0003 — Multi-branch by `branch_id` scoping; patients global

**Context:** 2 real branches; same person can visit either.
**Decision:** Branch-scoped tables carry `branch_id` (appointments, visits, invoices, schedules, staff
assignments). **Patients are global** (no branch_id). Scoping enforced at the data-access layer, not UI.
**Consequences:** (+) full cross-branch history for a patient; clean isolation between branches; easy
to add branch 3. (−) every branch query must remember the scope — enforced by a base repository helper

- cross-branch API tests. A future hard-isolation mode is a flag, not a migration.

## ADR-0004 — REST + OpenAPI (no GraphQL)

**Context:** Well-understood resource model (patients, appointments, visits, invoices).
**Decision:** REST; OpenAPI spec generated from NestJS decorators; typed client generated from spec.
**Consequences:** (+) simpler at this scale, spec is the contract, easy to test and document. (−) no
flexible over-fetch avoidance — fine for a known client set.

## ADR-0005 — Auth: staff password + JWT/refresh; patient phone + SMS OTP

**Context:** Staff need strong auth; patients in Egypt live on phone numbers.
**Decision:** Staff: email/phone + password (Argon2id) → JWT access (15m) + rotating refresh (7d,
reuse detection); TOTP 2FA for admin roles. Patient: phone + SMS OTP → same JWT pair, `type` claim.
RBAC + branch scope enforced in API/data layer.
**Consequences:** (+) stateless, simple scaling, no session store. (−) refresh-token theft window
mitigated by rotation + reuse detection + revocation. Patient tokens can't reach staff endpoints (type guard).

## ADR-0006 — Postgres-backed job table + cron (no Redis broker)

**Context:** A few hundred reminders/day; SMS dispatch; no need for complex queues.
**Decision:** `job` table + node-cron claim loop in the api process. Row-locked claims make it safe to
run in N copies later.
**Consequences:** (+) ~200 lines, debuggable with `psql`, zero extra infra. (−) not for high-throughput
or complex routing — Redis/BullMQ is the documented phase-2 upgrade.

## ADR-0007 — In-process WebSockets (same NestJS process)

**Context:** Real-time chat + optional live appointment updates; single node for MVP.
**Decision:** WS served by the same NestJS process; messages persisted to Postgres; in-process fan-out.
**Consequences:** (+) no broker, trivially consistent (same DB). (−) not horizontally scalable yet —
scaling path = Redis pub/sub or sticky sessions (documented).

## ADR-0008 — S3-compatible object storage, presigned URLs

**Context:** Chat files, external lab PDFs, (later) uploads. PHI must not live in the app volume.
**Decision:** MinIO in dev, Cloudflare R2 (or S3) in prod. Private bucket; short-lived presigned URLs
for read/write; versioning on.
**Consequences:** (+) durable, encrypted, cheap (R2 egress-free), trivial backup via versioning. (−)
one more external dependency — acceptable, it's the correct home for files.

## ADR-0009 — Docker Compose on a single VPS + Caddy; GitHub Actions

**Context:** 2-branch clinic, ≤50 staff, ≤500 visits/day. Not a platform company.
**Decision:** Compose on one VPS (api, web, postgres, minio-dev); Caddy auto-TLS/HSTS/rate-limit;
GitHub Actions CI/CD (PR → CI, main → staging auto, tag → prod with approval).
**Consequences:** (+) boring, debuggable, cheap; the right size. (−) single node = single point of
failure — mitigated by backups + fast redeploy, not HA. Upgrade path: Terraform + managed DB +
multi-node (documented, not built).

## ADR-0010 — Immutable clinical records (lock-after-complete) + append-only audit

**Context:** Medical records need integrity and non-repudiation; edits after the fact are a legal risk.
**Decision:** A `completed` visit is locked — app guard + optional DB trigger; corrections are new
attributed `clinical_note` rows. `audit_log` is append-only (INSERT-only DB role). No hard delete of
clinical data for any role; deactivation hides, preserves.
**Consequences:** (+) strong integrity/audit story (threat T1–T3). (−) doctors can't "fix" typos in
place — they add a correction note (acceptable, and the honest clinical norm).

## Phase 0 tooling decisions

### ADR-0011 — Prisma as the ORM

**Context:** Phase 0 must commit to an ORM (TBD in AGENTS.md): Prisma vs TypeORM.
**Decision:** Prisma. **Why:** first-class TypeScript (generated types feed `packages/shared`),
transaction API fits the slot-claim and billing state machines, `migrate diff` yields reviewable
SQL, `prisma migrate` is a clean CI gate. TypeORM's decorators fight strict TS and its migrations
are less predictable.
**Consequences:** (+) typed models end-to-end, simple CI. (−) Prisma Client runtime overhead —
irrelevant at this scale.

### ADR-0012 — Monorepo tooling: npm workspaces + Vitest + ESLint(flat)/Prettier

**Context:** Simplest toolchain that satisfies AGENTS.md (strict TS, lint gate, one test runner
across apps).
**Decision:** npm workspaces (no pnpm/turborepo until parallelism is felt); Vitest everywhere
(fast, TS-native, shared config); ESLint flat config + Prettier; Conventional Commits.
**Consequences:** (+) zero extra moving parts, one lockfile, CI is one language of commands.
(−) npm workspaces installs slower than pnpm — acceptable at 3 packages.
