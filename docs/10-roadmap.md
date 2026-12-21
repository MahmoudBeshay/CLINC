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

Patient registration/search/duplicate-warning · patient portal (OTP login, profile, history) · slot
engine + availability API + atomic claim · staff booking + patient booking (30-day window, 24h
cancel rule) · check-in/no-show · reminder job + SMS gateway (1 provider) · in-app notifications.
**Gate:** patient books on phone, gets SMS, cancels within rules, receptionist sees it all;
parallel-booking test proves no double-book.

## Phase 2 — Clinical

Visit lifecycle + vitals · notes + ICD-10 diagnosis · lock-after-complete + correction notes ·
prescriptions + AR/EN PDF · lab catalog/orders/result entry + patient notification · patient 360
timeline (cross-branch history).
**Gate:** full visit → completed, locked record, PDF prescription, lab result the patient is SMS'd about.

## Phase 3 — Billing, Reports, Chat (MVP complete)

Invoices (auto-draft from visit + manual) · payments (partial) · void/refund · AR/EN PDF receipt ·
reports (revenue, by-doctor, unpaid, lab) + CSV · shared clinic-inbox chat + document upload (R2,
presigned) + real-time + PHI audit.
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
