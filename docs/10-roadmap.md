# Phased Implementation Roadmap & MVP Acceptance Criteria

Sizes are rough (you + me). Gates are the real checkpoints — a phase is done when its gate passes,
not when a date has passed. **No implementation until this plan is approved.**

## Phase 0 — Foundations

**Status: COMPLETE (2026-12-21).** Gate verified end-to-end against the running dev stack: branch
admin login → sees only their branch (`GET /admin/branches`), cross-branch detail → 403, audit log
shows their login events (super-admin view), receptionist → 403 on audit log. 28/28 API integration
tests green (auth, RBAC, audit, admin) incl. DB-level append-only (non-superuser test role) and
refresh-token reuse detection. CI pipeline in `.github/workflows/ci.yml` (typecheck → lint → tests
against postgres:16 service → build). Known deferrals: MinIO unavailable in the local Docker
registry (S3 config ready for Phase 1), SMS gateway TBD (Phase 1), refresh auto-rotation on the web
client (re-login for now).

Monorepo (`apps/web` Next.js, `apps/api` NestJS, `packages/shared` types) · Docker Compose dev env
(api, web, postgres, minio) · CI (lint+typecheck+tests → build) · staff auth (Argon2id, JWT+refresh,
TOTP for admins) · RBAC + branch-scoping scaffold · audit-log core (INSERT-only DB role) · i18n
AR/EN + RTL · admin: branches, staff, doctors, schedules.
**Gate:** a branch admin logs in, sees only their branch, and the audit log shows their actions.

## Phase 1 — Patients & Appointments

**Status: COMPLETE (2026-12-21).** Gate verified live on the dev stack: patient +201002000001
logged in via OTP → saw profile → picked branch/doctor/date → booked a slot (source PATIENT,
booking_confirm in-app+SMS) → reminder job queued at slot−24h → cancelled within the 24h rule
(job dropped, cancel notification sent) → branch admin's day list shows it. 98/98 API tests green
incl. AC1 (cross-branch 404/403), AC3 (10 parallel bookings → exactly one 201, partial unique
index), AC5 (audit rows for create/cancel/patient-view; append-only DB role). Shipped: patient
OTP auth (5/min + 15/hr rate limits, 5-attempt codes, `type:patient` JWTs, self-scope guard),
patient CRUD with duplicate warnings, slot engine (30-day window, breaks, 24h cancel boundary),
availability, booking with atomic slot claim, state machine (check-in/no-show/cancel), staff +
patient appointment lists, Postgres job runner (SKIP LOCKED claims, 3-attempt retry) + 24h
reminder, notification fan-out (in-app + SMS via `SmsSender` interface; `none` provider in dev —
real gateway still a human decision, one-file drop-in), patient web portal (AR/EN RTL), public
branch/doctor catalog. Dev-only `DEV_OTP` env for known login codes. Deferred: patient web
auto-refresh (re-login on 15-min expiry), walk-in flow (Phase 2 with visits).

Patient registration/search/duplicate-warning · patient portal (OTP login, profile, history) · slot
engine + availability API + atomic claim · staff booking + patient booking (30-day window, 24h
cancel rule) · check-in/no-show · reminder job + SMS gateway (1 provider) · in-app notifications ·
staff appointment dashboard + design shell (delivered in Phase 2, tasks 11–12).
**Gate:** patient books on phone, gets SMS, cancels within rules, receptionist sees it all;
parallel-booking test proves no double-book.

## Phase 2 — Clinical

**Status: COMPLETE (2026-12-23).** Gate verified live on the dev stack from a clean seed: REC
booked + checked in the dev patient (check-in response carries `data.visitId`) → visit vitals/
notes/diagnoses → ordered CBC + FBS → 2-line prescription → **complete** (post-complete vitals and
diagnosis writes → 409 `visit_completed`; correction note accepted) → AR/EN print views (sheet
dir rtl/ltr) → CBC result entered → `notification` rows `in_app` + `sms` type `lab_result` (status
sent) → dev patient logged into the portal via OTP (dev code) and read `/me/patient`. 201/201 API
tests green incl. AC4 (completed visits locked; correction flow works and is audited), RBAC sweep,
PHI-in-logs, cross-branch isolation. Shipped: visit lifecycle (check-in opens visit in the same
tx; walk-in `POST /visits`), vitals (range-checked merge), clinical notes + ICD-10 diagnoses
(new primary demotes), lock-after-complete + attributed correction notes (ADR-0010), e-prescription
(lazy row, save-replaces-all-lines, DOC-own writes), lab catalog (no delete — deactivate), lab
orders (DOC-own) + work queue + result entry with patient notification, patient 360 timeline
(SA/BA(branch)/DOC, REC 403, access logged), staff clinical UI (visit screen, labs, print).
Deferred: prescription PDF endpoint (web print view instead), patient-portal result visibility
(Phase 3).

Visit lifecycle + vitals · notes + ICD-10 diagnosis · lock-after-complete + correction notes ·
prescriptions + AR/EN print sheet · lab catalog/orders/result entry + patient notification ·
patient 360 timeline (cross-branch history) · staff clinical UI (visit screen, labs, print).
**Gate:** full visit → completed, locked record, print-ready AR/EN prescription sheet, lab result the patient is notified about.

## Phase 2.5 — Security & Quality Gates

**Status: COMPLETE (2026-12-24).** Gate verified from a clean slate: after `docker compose down -v &&`
`docker compose up -d && npm run db:reset`, all 10 gates exited 0 in order on commit `61d8852` —
`lint` (0 warnings, `--max-warnings 0`) · `audit` (SCA moderate+ vs `.sca-baseline`) · `scan:sast`
(Semgrep, 0 findings) · `scan:trivy:fs` (lockfile vulns + committed secrets) · `typecheck` · `test`
(22 files / 203 tests) · `build` (shared + api + web) · `e2e` (3/3 core loops) · `load` (k6: p95 = 16 ms,
failed 0.00%, checks 100% over 44,556 requests) · `scan:dast` (3 findings, all baselined in
`infra/zap/README.md`). PR #3 CI green on the same code (4/4 jobs: `ci`, `sca`, `sast`, `trivy-fs`; head
`61d8852`). The `main` `verify` job (image scan → E2E → DAST → load) **ran on main and is GREEN**
(run 51533560606, `main` @ `6bd2990`, 2026-12-24): Trivy image scan (baselines effective remotely),
E2E 3/3, DAST — scripts loaded under the lowercase `httpsender` folder (the first two main runs
failed on case-sensitive `loaddir` matching, fixed in PR #5, and on the report write needing
uid-1000 write access to the mounted dir, fixed in PR #6 — both documented in
`infra/zap/README.md`) with 3 findings all baselined — and k6 load smoke p(95)=12.71 ms (<300 ms),
checks 128,500/128,500 (100%). ASVS L1 checklist re-run (doc 07, 2026-12-24): in-scope items covered by
the gates; 7 open items tracked, of which 1 — the first `verify` run on main — was resolved the same day
by the green run above; none deleted. Shipped: `scripts/security-gates.mjs` gate runner (Docker images, local ≡
CI), PR security jobs (`sca`/`sast`/`trivy-fs`), `main` `verify` job, OpenAPI spec endpoint
(`GET /api/v1/openapi.json`, the ADR-0004 artifact that was missing), E2E Playwright 3 core loops, k6
availability smoke, ZAP baseline (`infra/zap/README.md`), versioned baselines (`.sca-baseline`,
`.trivyignore`, `.semgrep-allowlist` — every entry justification + tracker issue), and the agent
done-gate (AGENTS.md §I.11/§M). This is the done-gate the plan enforced — now itself verified.
Deferred (VPS-dependent, go-live): staging auto-deploy, prod/staging config, monitoring/alerting,
backups + restore drill, TLS at the edge. Plan: `docs/superpowers/plans/2026-12-23-phase25-security-gates.md`
(inserted between completed Phase 2 and Phase 3; no renumbering of Phase 3/4).

Zero-tolerance policy: ESLint `--max-warnings 0` · npm audit SCA (moderate+) · SAST Semgrep (any finding
fails) · Trivy MEDIUM+ fails (LOW/INFO reported) — on every **PR**; Docker image scan on **main**. A
versioned baseline (`.trivyignore`, `.semgrep-allowlist`) holds documented false positives only — each entry
needs a justification + tracker issue; new findings always fail. Scanner commands run through one wrapper
(`scripts/security-gates.mjs`, Docker images) so local and CI are identical.

E2E Playwright: the 3 implementable core loops now (patient book→history→cancel, receptionist
register→book→check-in, doctor visit→complete→lock→lab result→notification); the billing + chat loops land
in Phase 3 with those features (docs 08 ruling). k6 load smoke (availability p95 < 300 ms). DAST: OWASP ZAP
baseline on **main** (OpenAPI-driven API users + web surfaces) — needs the OpenAPI spec endpoint, an approved
design artifact (ADR-0004/docs 04) that was never shipped; added in this phase.
**Agent done-gate (AGENTS.md §I/§M):** an agent may not claim work done until local fast gates pass
(typecheck, lint 0 warnings, full tests, Semgrep, Trivy fs) **and** the CI run is green including DAST.

**Gate:** all scan/test jobs green on PR + main · zero findings outside the baseline · E2E + k6 pass on main ·
ASVS L1 checklist re-run (docs 07).

## Phase 3 — Billing, Reports, Chat (MVP complete)

Invoices (auto-draft from visit + manual) · payments (partial) · void/refund · AR/EN PDF receipt ·
reports (revenue, by-doctor, unpaid, lab) + CSV · shared clinic-inbox chat + document upload (R2,
presigned) + real-time + PHI audit · reports + chat + billing UI, patient portal results view.
**Gate:** a full day-in-the-life — 50 booked patients, a walk-in, visits completed, invoices paid,
reports exported, one chat with an uploaded lab report.

## Phase 4 — Post-MVP (queued, designed later)

Online payments (gateway chosen then: Fawry/Vodafone Cash/Paymob/MyFatoora) · patient↔doctor direct
chat · cross-branch analytics · Terraform + multi-server + Redis/BullMQ · pen test + ASVS L2 + real-data
residency + insurance billing (if ever).

## MVP Acceptance Criteria (testable)

Each maps to an automated test (see testing strategy).

1. **Branch isolation**: two branches exist; branch A staff get 404/403 on branch B
   patients/appointments/invoices — proven by API tests, not UI.
2. **Patient full loop**: OTP login → book (real availability, 30-day window) → 24h SMS reminder →
   check-in → visit → patient sees result + prescription.
3. **No double-booking under concurrency**: N parallel bookings on one slot → exactly one succeeds.
4. **Immutable completed visits**: API rejects edits after complete; correction-note flow works and is audited.
5. **Audit completeness**: every audit-worthy event logged; `audit_log` not writable (UPDATE/DELETE)
   by any app DB role.
6. **Billing integrity**: open → partial → paid, void + refund paths, AR/EN PDF receipt; totals/tax correct.
7. **Chat round-trip**: real-time delivery, file upload/download, staff sees unread in inbox; messages audited.
8. **Restore drill**: latest backup restores to a fresh Postgres with zero loss beyond RPO window; scripted + documented.
9. **CI gates every merge**; staging deploy is one click in Actions; prod behind manual approval.
10. **OWASP ASVS L1** checklist complete; open items documented in threat model.

## Sequencing rationale

- Foundations first: auth/RBAC/audit/branch-scoping are load-bearing; building features before them
  means rewriting them.
- Appointments before clinical: the slot engine and notifications are the riskiest shared pieces;
  clinical is more linear CRUD once the loop exists.
- Billing + chat last: they consume stable upstream data (visits, labs, invoices) and chat is the
  heaviest UX — landing it last means the MVP's core (book→visit→bill) is shippable even if phase 3
  slips.
- **Security & quality gates (Phase 2.5) before billing/chat:** billing handles money and is the
  highest-risk feature remaining; the zero-tolerance done-gate (scans + E2E + DAST + load) must be in
  place and proven green before it is built.
