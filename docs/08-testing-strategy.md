# Testing Strategy

Goal: catch the classes of bugs that hurt a clinic (double-booking, wrong patient data, lost money,
leaked PHI) before they ship. TDD where practical on domain logic (scheduling, billing, RBAC).

## Layers

### 1. Unit (fast, in-process)

- Domain services: slot generation, availability, invoice totals/tax/discount, payment state machine
  (open→partial→paid, void, refund), cancellation rules (24h), OTP expiry/attempt logic.
- Framework: Vitest (shared across web/api). Target: high coverage on **money + scheduling** code.

### 2. API / integration (supertest + real Postgres in testcontainer)

- Every endpoint: happy path + auth/permission failures.
- **Cross-branch isolation**: branch A token gets 404/403 on branch B resources (acceptance #1).
- **Patient self-scoping**: patient token can't read another patient's data.
- **Lock-after-complete**: PATCH completed visit → 403; correction-note path works.
- **Concurrency**: N parallel `POST /appointments` for the same slot → exactly one 201, rest 409
  (acceptance #3). Run in CI.
- **Audit**: each clinical write asserts an `audit_log` row with correct actor.

### 3. E2E (Playwright)

- Core loops only (not every screen):
  - Patient: OTP login → book → see in history → cancel (valid window).
  - Receptionist: register → book → check-in.
  - Doctor: complete visit → prescription PDF → lab result → patient notified.
  - Billing: complete → invoice → pay → receipt PDF.
  - Chat: send/receive real-time + file upload round-trip.
- Runs against the full Compose stack in CI (staging-like).

### 4. Security (automated where possible)

- PHI-in-logs test: assert no PHI fields in captured log output.
- RBAC matrix test: programmatic sweep of role×endpoint expectations (from doc 02) — fails on any
  over/under-permission.
- ASVS L1 checklist (manual, per phase) tracked in a doc.

### 5. Ops / reliability

- **Restore drill (acceptance #8)**: script spins a throwaway Postgres from latest backup, runs
  checksum/rowcount query, compares to prod; run monthly + in staging CI.
- Load smoke: k6 script — availability API p95 < 300ms and booking under modest concurrency.

## CI gating (GitHub Actions)

Every PR: typecheck (TS strict) → lint (ESLint) → unit → API/integration → build.
Merge to main: + E2E + load smoke → build image → deploy staging (auto) → prod (manual approval).
**Nothing reaches prod without a green pipeline** (acceptance #9).

## Test data

- Seed script (faker + ICD-10 sample) for dev/staging; deterministic fixtures for API tests.
- No real PHI in any test environment — hard rule.

## Coverage policy

- No arbitrary % gate. Requirement: **all** scheduling, billing, and auth/RBAC logic has direct unit
  or API tests; every acceptance criterion maps to at least one automated test (matrix in doc 10).
