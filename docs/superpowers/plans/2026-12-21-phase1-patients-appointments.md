# Phase 1 — Patients & Appointments Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Patients register, log in with phone+SMS OTP, book real available slots (staff or self), and cancel within the 24h rule — with atomic no-double-book claims, audit, notifications, and a reminder job.

**Architecture:** New NestJS modules (`patients`, `appointments`, `jobs`, `notifications`) + patient-OTP auth extension of the existing `auth` module. A pure, unit-tested slot engine derives slots from `doctor_schedule`; the Postgres unique partial index on `appointment(doctor_id, slot_start) WHERE status IN ('scheduled','checked_in')` is the concurrency guarantee. Jobs run via a 30s claim loop (`FOR UPDATE SKIP LOCKED`) in the api process (ADR-0006). SMS goes through a provider interface; the `none` provider (log-only) is the default so all flows and tests run without a gateway.

**Tech Stack:** NestJS 11, Prisma 6 + Postgres 16, Vitest + supertest (testcontainer-style local Postgres as in Phase 0), Next.js 15 web patient portal, existing zod/env/audit/rbac infrastructure.

**Spec:** `docs/10-roadmap.md` §Phase 1 · `docs/01-prd.md` F1/F3/F9/F10 · `docs/03-workflows.md` W2/W3 · `docs/05-data-model.md` · `docs/06-api-design.md` · `docs/07-threat-model.md` T6/T7/T8/T10/T12 · ADR-0003/0005/0006/0010.

## Global Constraints

- TS `strict`, no unexplained `any`; controllers → services → prisma, no business logic in route handlers.
- Errors: `409 {error:{code:"slot_taken",...}}` (only doc-specified code); other codes are new — use snake_case (`cancellation_too_late`, `otp_invalid`, `otp_rate_limited`, `not_a_patient`, `patient_not_found`).
- Money `Decimal`, times `timestamptz`, clinic timezone **Africa/Cairo = fixed UTC+3** (Egypt has no DST — a fixed offset helper is correct and testable).
- Branch scope injected server-side via `BranchScopeService` (never from client for staff queries); patients are **global** (no branch_id on patient).
- Patient self-scope: a patient token reaches only the caller's own records — enforced by one shared `PatientSelfScope` helper (404 on foreign ids, never 403 — don't leak existence).
- Audit rows (`audit_log`) for: staff patient record access (`GET /patients/{id}`), patient create/update, every appointment state change, OTP login success + failure.
- PHI rules: never log OTP codes, phone numbers in log messages, or clinical content. Structured pino only.
- Slot window: **30 days** from today (inclusive, clinic TZ). Self-cancel: free **≥24h** before slot; inside 24h blocked for patients, staff always may cancel.
- OTP: 6-digit numeric, stored **sha256-hashed**, expires **5 min**, request rate limit **5/min/phone + 15/hour/phone** (counts requests, not failures), max **5** verify attempts per code (plan decision — docs count attempts but give no cap).
- SMS is best-effort: failures leave the `notification` row `pending`/retry; the app never fails because of SMS.
- Conventions: `?page=&per_page=` → `{data, meta:{page,total}}`; list endpoints return `{data}`; dates in queries `YYYY-MM-DD` (clinic TZ).
- Web: AR/EN (RTL-first) via existing `apps/web` i18n; patient portal under `/patient`.

## Review Focus

Failure modes the spec implies but only one test owns — each is pinned in the owning task:

1. **Break not aligned to slot grid** (e.g. break 10:07–10:23 on a 15-min grid) → every slot *overlapping* the break is excluded, not just exact matches. (Task 2)
2. **Slot boundary "now"** — a slot whose start is 10s in the past must not be offered. (Task 2/6)
3. **Self-cancel exactly at the 24h boundary** → `>= 24h` allowed, `23h59m` rejected; no off-by-one. (Task 8)
4. **OTP reuse after consumption / wrong-purpose code** → 401 `otp_invalid`; consumed code cannot be verified twice. (Task 3)
5. **IDOR: patient A listing/cancelling patient B's appointment** → 404 via shared self-scope helper. (Task 9)
6. **N parallel bookings on one slot** → exactly one 201, rest 409 `slot_taken` (AC3). (Task 7)

---

### Task 1: Schema — patients, OTP, appointments, jobs, notifications

**Files:**
- Modify: `apps/api/prisma/schema.prisma`
- Create: `apps/api/prisma/migrations/20261221000001_phase1_patients_appointments/migration.sql`
- Modify: `apps/api/prisma/seed.ts` (dev patient +201002000001)
- Test: `apps/api/test/schema.test.ts`

**Interfaces:**
- Produces (Prisma models, camelCase fields):
  - `Patient { id, userId?: String@unique, full_name_ar, full_name_en?, dob: DateTime?@db.Date, gender?: String, mobile: String@unique, nationalId?, address?, bloodType?, allergies?: String, notes?: String, active: Bool, deactivatedAt?: DateTime, createdAt, updatedAt }` (`@@map("patient")`)
  - `User` gains `isPatientAccount Boolean @default(false)`; `Patient` links via `User.patient?` 1:1.
  - `OtpCode { id, phone, codeHash: String@unique, purpose: 'login' (enum OtpPurpose), expiresAt, attempts: Int@default(0), consumedAt?: DateTime, createdAt }` (`@@index([phone])`)
  - `Appointment { id, branchId, patientId, doctorId, slotStart: DateTime, slotMinutes: Int, status: AppointmentStatus, source: AppointmentSource, cancelReason?, cancelBy?: String, createdAt, updatedAt }` — enums `AppointmentStatus { SCHEDULED, CHECKED_IN, COMPLETED, CANCELLED, NO_SHOW }`, `AppointmentSource { RECEPTION, PATIENT, WALK_IN }` (`@@index([branchId, slotStart])`, `@@index([patientId])`, `@@index([doctorId, slotStart])`)
  - `Job { id, type: String, payload: Json, status: JobStatus@default(QUEUED), attempts: Int@default(0), lockedBy?: String, runAfter: DateTime, lastError?: String, createdAt, updatedAt }` — enum `JobStatus { QUEUED, RUNNING, DONE, FAILED }`, `@@index([status, runAfter])`
  - `Notification { id, userId, channel: 'in_app'|'sms' (enum), type: String, payload: Json, status: 'pending'|'sent'|'failed' (enum), attempts: Int@default(0), lastError?: String, createdAt, updatedAt }` (`@@index([userId, createdAt])`)
- The unique **partial** index (Prisma cannot express partial indexes — raw SQL, forward-only):
  ```sql
  CREATE UNIQUE INDEX appointment_slot_claim
    ON appointment (doctor_id, slot_start)
    WHERE status IN ('SCHEDULED', 'CHECKED_IN');
  ```

- [ ] **Step 1: Failing test** — `schema.test.ts`: assert (via `prisma.$queryRaw`) that the partial index exists (`pg_indexes` row `appointment_slot_claim`), that `user.is_patient_account` column exists, and insert two rows: same doctor+slot both SCHEDULED → second throws a unique violation.

- [ ] **Step 2: Run to verify failure** — `npx vitest run test/schema.test.ts` (expect FAIL: index missing).

- [ ] **Step 3: Implement** — add models to `schema.prisma`; write `migration.sql` above as the **only** file in a new migration dir (forward-only; run with `prisma migrate deploy` — the existing CI flow already runs migrations); add `isPatientAccount` to `User`; extend seed with one dev patient (phone `+201002000001`, full_name_ar `مريض تجريبي`).

- [ ] **Step 4: Run** — `npx prisma migrate deploy` then `npx vitest run test/schema.test.ts` (expect PASS).

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: phase 1 schema - patients, otp, appointments (+slot-claim index), jobs, notifications"`

### Task 2: Slot engine (pure)

**Files:**
- Create: `apps/api/src/slots/slots.service.ts`, `apps/api/src/slots/cairo-tz.ts`
- Test: `apps/api/test/slots.test.ts` (pure unit tests — no DB)

**Interfaces:**
- `cairoTz`: `cairoDate(y,m,d)` → UTC `Date` (fixed +3h), `toCairoDayKey(d: Date) → 'YYYY-MM-DD'`, `addDays`.
- `SlotsService`:
  - `slotsForDay(schedule: { start: string; end: string; breaks: {start:string;end:string}[] }, slotMinutes: number, day: Date): Date[]` — tile from `start` in `slotMinutes` steps; a slot is emitted iff `slotStart < end`, its end `<= end-of-schedule` day boundary, and it does **not overlap any break** (`breakStart < slotEnd && breakEnd > slotStart`); returns UTC Dates.
  - `isWithinWindow(day: Date, now: Date) → boolean` — today ≤ day ≤ today+30 (clinic TZ days, inclusive).
  - `isCancellableByPatient(slotStart: Date, now: Date) → boolean` — `slotStart - now >= 24h` (boundary: exactly 24h → true).

- [ ] **Step 1: Failing tests** — cover: (a) 09:00–10:00 / 15min → exactly 4 slots at 09:00,09:15,09:30,09:45; (b) 30min doctor → 2 slots; (c) break 09:15–09:45 drops those slots but keeps 09:00 and 09:45; (d) **unaligned break 09:07–09:23 drops 09:00 and 09:15 slots** (overlap rule) and keeps 09:30; (e) window: today+30 → true, today+31 → false; (f) 24h boundary: `slotStart = now+24h` → true, `now+24h-1s` → false. Use fixed `now` values.

- [ ] **Step 2: Run to verify failure** — `npx vitest run test/slots.test.ts` (FAIL: module missing).

- [ ] **Step 3: Implement** — pure functions per the interface; no Prisma imports.

- [ ] **Step 4: Run** — `npx vitest run test/slots.test.ts` (PASS).

- [ ] **Step 5: Commit** — `git commit -m "feat: slot engine - schedule tiling, breaks, 30-day window, 24h cancel rule"`

### Task 3: Patient OTP auth

**Files:**
- Create: `apps/api/src/patients/patient-otp.controller.ts`, `apps/api/src/patients/patient-otp.service.ts`, `apps/api/src/patients/otp-rate-limiter.ts`, `apps/api/src/patients/patient-jwt.guard.ts`
- Modify: `apps/api/src/auth/auth.service.ts` (reuse JWT signing — extract `signStaffTokens`-style `signPatientTokens(user)` with `type:'patient'` claim) or a shared token helper in `auth`
- Modify: `apps/api/src/auth/staff-jwt.guard.ts` — reject tokens with `type !== 'staff'` (defense in depth; T6)
- Test: `apps/api/test/patient-otp.test.ts`

**Interfaces:**
- `POST /api/v1/auth/patient/otp/request` body `{ phone }` → sends code via `SmsSender` (Task 4 interface; inject as abstract class `SmsSenderProvider` token — in Task 3, inject via `SmsModule` created in Task 4, or order Task 4 first).
- `POST /api/v1/auth/patient/otp/verify` body `{ phone, code, fullNameAr? }` → `{ data: { access, refresh, patient } }`.
- Verify resolution order: existing `isPatientAccount` user → tokens; patient row without user → create user, link, tokens; unknown phone → create user (`isPatientAccount`, `fullName = full_name_ar || phone`) + patient row, tokens; **staff phone** → `400 not_a_patient`.
- JWT: same secrets/TTLs as staff, `type: 'patient'`, `sub` = user id, no role.
- `PatientJwtGuard`: verifies + requires `type === 'patient'`; rejects staff tokens.
- `OtpRateLimiter`: in-memory per-phone counters (like `FailureRateLimiter` structure but counts **all requests**: 5/60s and 15/3600s) → `429 otp_rate_limited`.
- Code: `crypto.randomInt(0, 1_000_000)` zero-padded to 6 digits; store `sha256(code)`; expiry 5min; `attempts` max 5 then row ignored (still returns `otp_invalid`, don't leak); success sets `consumedAt` and writes audit row (`patient_otp_login`, success/failure).
- Rate-limit + expiry + attempt tests hit the real endpoints (supertest) — no mocking of limiter internals.

- [ ] **Step 1: Failing tests** — happy path (request → read code from the `none` sender's captured outbox or `otp_code` row → verify → tokens → `GET /me/patient` with patient token); staff phone rejected; 6th request in a minute → 429; wrong code 5× → 6th correct code rejected (`otp_invalid`); consumed code 2nd verify → 401; staff token sent to patient endpoint → 401; patient token sent to `/staff`-guarded endpoint → 401.
  - Capturing the code in tests: read `codeHash` from DB and brute-force is wrong — instead the test computes `sha256(candidate)` for the **generated** code exposed by the `none` sender's in-memory outbox (the none provider records `{to, text}` in a static array; tests clear+read it). This keeps "codes are hashed at rest" real.
- [ ] **Step 2: Run to verify failure.**
- [ ] **Step 3: Implement** per interface.
- [ ] **Step 4: Run** — `npx vitest run test/patient-otp.test.ts` (PASS).
- [ ] **Step 5: Commit** — `git commit -m "feat: patient OTP auth (hashed codes, rate limits, type-claimed JWT, patient guard)"`

### Task 4: SMS sender + notifications core

**Files:**
- Create: `apps/api/src/notifications/sms.sender.ts` (abstract `SmsSender` + `NoneSmsSender` with in-memory outbox), `apps/api/src/notifications/notifications.module.ts` (global; provider chosen from `SMS_PROVIDER` env — `none` only for now), `apps/api/src/notifications/notification.service.ts`
- Test: `apps/api/test/notifications.test.ts`

**Interfaces:**
- `abstract class SmsSender { send(to: string, text: string): Promise<boolean> }`; `NoneSmsSender` pushes to `static outbox: {to,text}[]` and returns true (unit tests + dev both read it; **never logs the full text** — texts contain no OTP in production paths; OTP texts go through `sendOtp` which in `none` mode still pushes but the test outbox is the only reader).
- `NotificationService.notify(userId, type, payload)`: creates **two** rows (channel `in_app` + `sms`), then best-effort sends SMS via `SmsSender`; on failure row stays `status='pending'`, `attempts+1`, `lastError` set; success → `sent`. Never throws to the caller.
- Provider wiring: `SMS_PROVIDER=none` → `NoneSmsSender` (default). Real providers are drop-in `SmsSender` implementations bound in the module — the provider choice itself stays a human decision (documented TBD), the interface is what Phase 1 ships.

- [ ] **Step 1: Failing tests** — `notify` creates 2 rows with correct channel/type; sender failure → sms row `pending`, in_app row unaffected, no exception; outbox captured for `none`.
- [ ] **Step 2: Verify failure.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run — PASS.**
- [ ] **Step 5: Commit** — `git commit -m "feat: notification fan-out (in_app+sms) with none SMS provider and best-effort retry state"`

### Task 5: Patients CRUD (staff side)

**Files:**
- Create: `apps/api/src/patients/patients.controller.ts`, `patients.service.ts`, `patients.dto.ts`
- Test: `apps/api/test/patients.test.ts`

**Interfaces:**
- `GET /patients?search=&branch=&page=&per_page=` — REC/BA/DOC; branch-scoped via appointments (patient is global; "branch" = has ≥1 appointment in that branch, or was created in it — **decision**: scope by the patient's appointments in visible branches; no-appointment patients appear to super admins only). `search` matches `mobile` or `full_name_ar`/`full_name_en` (ILIKE).
- `POST /patients` — REC/BA; body `{ full_name_ar, full_name_en?, dob?, gender?, mobile, national_id?, address?, blood_type?, allergies?, notes? }`; response includes `duplicates: { phone: PatientRef[], name_dob: PatientRef[] }` computed from exact mobile match or (name+DOB) match — warning only, create proceeds. If `mobile` unique violation → `409 patient_phone_taken`.
- `GET /patients/{id}` — REC/BA/DOC (branch-scoped); **writes audit row** `action='patient_view'` (before/after null). Cross-branch → `404`.
- `PATCH /patients/{id}` — REC/BA (branch-scoped); audit row `patient_update` with `before`/`after` (PHI-safe: no clinical content in log output — DB row is fine, log line is not). Deactivation (`active:false` + `deactivatedAt`) hides from search.
- Branch assignment: patients get no branch; the creating staff's visible branches are recorded on appointments, not the patient. **Decision:** patient search scoping = super admin sees all; branch staff see patients with ≥1 appointment in a visible branch **plus** patients created in the last 24h by their branch (so a freshly registered patient is findable before first booking) — implement "created in last 24h" via `createdAt` + creator's branch recorded on `patient.createdByBranchId?` (add column in Task 1 schema — **amend Task 1 step 3**: `createdByBranchId String?`).

- [ ] **Step 1: Failing tests** — create → duplicate warning surfaces exact-phone match; search by phone fragment and by name; branch B staff GET branch-A patient's appointment-created record → 404; GET writes `patient_view` audit row (assert row in DB); PATCH updates + audit row with before/after; deactivated patient hidden from search; DOC can GET but not PATCH (403); REC can create (403→201 per RBAC: REC/BA may create).
- [ ] **Step 2: Verify failure.**
- [ ] **Step 3: Implement** (extend `patients.dto.ts` with zod/class-validator per existing `doctors.dto.ts` pattern).
- [ ] **Step 4: Run — PASS.**
- [ ] **Step 5: Commit** — `git commit -m "feat: patient registration, search with duplicate warnings, access-audited read, branch-scoped update"`

### Task 6: Availability endpoint

**Files:**
- Create: `apps/api/src/appointments/availability.service.ts`, extend `apps/api/src/appointments/appointments.controller.ts` (create module `appointments.module.ts`)
- Test: `apps/api/test/availability.test.ts`

**Interfaces:**
- `GET /doctors/{doctorUserId}/availability?date=YYYY-MM-DD&branch={branchId}` — staff (branch-scoped: doctor must be scheduled in caller's branch) **and** patient tokens (any branch where the doctor is scheduled; patient picks branch).
- Response: `{ data: { date, slots: { start: ISO, available: boolean, slotMinutes }[] } }` — slots from `SlotsService.slotsForDay` for each `DoctorSchedule` of that doctor+branch matching the weekday; `available = slot in window && slot > now && no appointment with status SCHEDULED|CHECKED_IN at (doctor, slot)`.
- Errors: doctor not found / not in a visible branch → 404; date outside 30-day window → `422 date_out_of_window`; no schedule that weekday → empty slot list (200).
- Performance: single query for the day's booked slots (`WHERE doctor_id = ? AND slot_start::date = ? AND status IN (...)`).

- [ ] **Step 1: Failing tests** — seeded schedule 09:00–10:00 Mon, 15min: Monday date → 4 slots; book one → that slot `available:false`, others true; past-today-1h slot → not offered; branch-B staff for branch-A-scheduled doctor → 404; date today+31 → 422; patient token gets the same data for a branch the doctor is scheduled in.
- [ ] **Step 2: Verify failure.** [ ] **Step 3: Implement.** [ ] **Step 4: Run — PASS.**
- [ ] **Step 5: Commit** — `git commit -m "feat: live availability endpoint (window, booked exclusion, branch scope)"`

### Task 7: Booking with atomic claim

**Files:**
- Modify: `apps/api/src/appointments/appointments.service.ts` (create), `appointments.controller.ts`
- Test: `apps/api/test/booking.test.ts`

**Interfaces:**
- `POST /appointments` body `{ doctorUserId, branchId, slotStart (ISO), source? }` — staff (REC/BA; branch must be in caller's scope; `source` forced `reception`|`walk_in`) **or** patient (branch/doctor must be a valid schedule pairing; `source='patient'`).
- Service: `prisma.$transaction` — re-check slot inside window + not past; create appointment (`branchId` server-resolved from the doctor's schedule for that branch/weekday — **never trust client branch beyond validation**). Catch Prisma `P2002` on the partial index → `409 { error: { code: 'slot_taken' } }`.
- On success: `NotificationService.notify(patient.userId, 'booking_confirm', {appointmentId, slotStart})`.
- Audit: staff booking → `appointment_created` row.

- [ ] **Step 1: Failing tests** — happy path staff + happy path patient; **concurrency: 10 parallel `POST` on the same free slot → exactly one 201, nine 409 `slot_taken`** (AC3 — use `Promise.all` on one supertest app); patient booking outside window → 422; staff booking into non-visible branch → 404; notification rows (in_app+sms) exist for the patient; audit row for staff booking.
- [ ] **Step 2: Verify failure.** [ ] **Step 3: Implement.** [ ] **Step 4: Run — PASS.**
- [ ] **Step 5: Commit** — `git commit -m "feat: booking with atomic slot claim (partial index, P2002->slot_taken, confirmations)"`

### Task 8: Status transitions (check-in, no-show, cancel)

**Files:**
- Modify: `appointments.service.ts`, `appointments.controller.ts`
- Test: `apps/api/test/appointment-status.test.ts`

**Interfaces:**
- `PATCH /appointments/{id}/status` body `{ status, cancelReason? }`.
- Allowed transitions (enforced in service; anything else `422 invalid_transition`):
  - staff REC/BA (branch-scoped): `scheduled→checked_in`, `scheduled→no_show`, `scheduled→cancelled` (any time), `checked_in→completed` **rejected in Phase 1** with `422 completed_in_phase2` (Phase 2 owns it).
  - patient (self-scope 404): `scheduled→cancelled` only, and only if `slotStart - now >= 24h` else `422 cancellation_too_late`; `cancelBy` = patient user id; staff cancel sets staff user id.
- On cancel: notify patient (`appointment_cancelled`). On check-in: notify patient (`checked_in`).
- Audit row per transition (`appointment_status`, before/after status).

- [ ] **Step 1: Failing tests** — staff check-in OK; patient cancel at 25h OK / at 23h59 → `cancellation_too_late` / **exactly 24h → OK** (boundary); patient on foreign appointment → 404; staff cancel always OK; double check-in (already CHECKED_IN) → 422; `checked_in→completed` → `completed_in_phase2`; audit rows present.
- [ ] **Step 2: Verify failure.** [ ] **Step 3: Implement.** [ ] **Step 4: Run — PASS.**
- [ ] **Step 5: Commit** — `git commit -m "feat: appointment state machine - check-in, no-show, 24h self-cancel rule"`

### Task 9: Appointment lists (staff + patient self)

**Files:**
- Modify: `appointments.controller.ts`, `appointments.service.ts`; create `apps/api/src/patients/patient-self-scope.ts`
- Test: `apps/api/test/appointment-lists.test.ts`

**Interfaces:**
- `PatientSelfScope.assertOwn(patientId, caller)` — throws 404 unless `patientId === caller.userId`'s patient; used by every patient-side endpoint (single choke point, AGENTS §D).
- `GET /appointments?date=&branch=&status=&page=&per_page=` — staff branch-scoped (paginated).
- `GET /appointments/today` — REC/BA/DOC, branch-scoped, today's clinic-TZ appointments.
- Patient `GET /me/appointments?from=&to=` → own appointments only (self-scope), ordered by `slotStart`.

- [ ] **Step 1: Failing tests** — staff list respects branch (A sees none of B's); today list correct per clinic TZ (seed slot at Cairo 09:00 = UTC 06:00 and verify with fixed clock via `vi.useFakeTimers` or explicit now injection); patient sees exactly their own; patient A querying with A's token never sees B's rows even with crafted `?patientId=` (no such param — the endpoint ignores it); IDOR test: patient token + someone else's appointment id on the status endpoint → 404 (cross-checks Task 8's helper).
- [ ] **Step 2: Verify failure.** [ ] **Step 3: Implement.** [ ] **Step 4: Run — PASS.**
- [ ] **Step 5: Commit** — `git commit -m "feat: appointment lists - staff branch-scoped, patient self-scoped"`

### Task 10: Job runner + 24h reminder

**Files:**
- Create: `apps/api/src/jobs/jobs.module.ts`, `jobs.service.ts` (claim loop), `reminders.processor.ts`
- Modify: `apps/api/src/app.module.ts` (import JobsModule), booking/cancel services (enqueue reminder job)
- Test: `apps/api/test/reminders.test.ts`

**Interfaces:**
- `JobsService.start()` — `setInterval(30_000)` (also run once on start); stop on module destroy. Claim: `UPDATE job SET status='RUNNING', locked_by=$1 WHERE id IN (SELECT id FROM job WHERE status='QUEUED' AND run_after <= now() ORDER BY run_after LIMIT 5 FOR UPDATE SKIP LOCKED) RETURNING *` (single raw SQL, transactional).
- Dispatcher: `type='appointment_reminder'` → payload `{ appointmentId }` → load appointment+patient; if still SCHEDULED and within 24h of slot → `NotificationService.notify(userId,'appointment_reminder',{...})`; mark job DONE. Failure → `attempts+1`, `lastError`, back to QUEUED with `run_after = now()+5min` (max 3 attempts → FAILED).
- Enqueue at booking: `job(type='appointment_reminder', run_after = slotStart - 24h)`; on cancel → delete queued reminder job for that appointment.
- Test clock: tests insert jobs with `run_after` in the past and call the claim function directly (export `claimAndRun()`), not waiting on the interval.

- [ ] **Step 1: Failing tests** — booking enqueues a job at `slotStart-24h`; `claimAndRun()` with past `run_after` + still-scheduled appointment → notification rows (in_app+sms) + job DONE; appointment cancelled → job removed/ignored; sender failure → job re-queued with attempts=1, second run → FAILED at 3.
- [ ] **Step 2: Verify failure.** [ ] **Step 3: Implement.** [ ] **Step 4: Run — PASS.**
- [ ] **Step 5: Commit** — `git commit -m "feat: postgres job runner + 24h appointment reminder with best-effort retry"`

### Task 11: Patient web portal

**Files:**
- Create: `apps/web/src/app/patient/login/page.tsx`, `apps/web/src/app/patient/page.tsx`, `apps/web/src/app/patient/layout.tsx`, `apps/web/src/lib/patient-api.ts` (or extend `lib/api.ts` with a patient token helper)
- Test: build + typecheck (E2E of the portal loop is Phase 3's k6/Playwright territory; Phase 1 gate is verified live in Task 12)

**Interfaces (UI, AR/EN via existing i18n):**
- `/patient/login` — phone → "request code" → 6-digit input → verify; token in localStorage (mirrors staff pattern).
- `/patient` — profile card (`GET /me/patient`, editable basic fields via PATCH), **book**: pick branch → doctor → date (≤30d) → live slot grid (`/doctors/{id}/availability`) → confirm (`POST /appointments`); my appointments list with cancel button (calls status endpoint; shows "contact front desk" when <24h).
- No clinical content; RTL-first.

- [ ] **Step 1: Implement pages** following the `/staff` pages' structure (same api helper conventions, same i18n approach).
- [ ] **Step 2: Verify** — `npm run typecheck` and `npm run build -w @cms/web` green.
- [ ] **Step 3: Commit** — `git commit -m "feat: patient web portal - OTP login, booking flow, my appointments"`

### Task 12: Gate verification + docs

**Files:**
- Modify: `docs/10-roadmap.md` (Phase 1 status), `docs/06-api-design.md` (add the new error codes actually shipped: `cancellation_too_late`, `otp_invalid`, `otp_rate_limited`, `not_a_patient`, `invalid_transition`, `date_out_of_window`, `patient_phone_taken`), `.env.example` (SMS vars already present — verify), Obsidian `Home.md` + `Architecture`/`API Design` notes (append-only)

**Gate (roadmap §Phase 1):** "patient books on phone, gets SMS, cancels within rules, receptionist sees it all; parallel-booking test proves no double-book."

- [ ] **Step 1: Live run** — dev stack (api :3001, web :3000, postgres up): walk the gate by hand with curl/UI: OTP login (none provider outbox for the code), book, verify notification rows + `none` outbox, cancel ≥24h OK and <24h blocked, receptionist list/today shows all. Record what was observed.
- [ ] **Step 2: Full test suite** — `npm test -w @cms/api` (all green, report exact count) + typecheck + lint.
- [ ] **Step 3: Docs** — roadmap Phase 1 → COMPLETE with gate evidence; append shipped error codes to 06-api-design.md (doc-drift rule: code and doc move together); Obsidian append (Home status + API Design note) — **not** a graphify/Obsidian regeneration (that's the post-merge refresh step, per AGENTS §J).
- [ ] **Step 4: Commit** — `git commit -m "docs: phase 1 complete - gate verified, error codes documented"`

## Open decisions recorded (for the report, not blockers)

- **SMS provider**: interface shipped with `none`; choosing twilio/unifonic + credentials is a human decision at first real SMS (PRD: "provider chosen at Phase 1" — architecture makes it a one-file drop-in).
- **Idempotency-Key**: 06-api-design says bookings "accept optional Idempotency-Key" but 05-data-model defines no idempotency table → Phase 1 does not store it; logged as a spec gap (docs note in Task 12), revisit with payments (Phase 3/4) where it matters most.
- **OTP verify attempt cap (5)** and **daily per-phone OTP cap** (T12 names it, no number): plan decisions — cap of 5 attempts per code shipped; daily cap deferred (the 15/hour limit already bounds cost; note in threat-model open items).
- **Schedule overlap semantics** (two overlapping rows for one doctor/branch/weekday): not defined in docs → Phase 1 generates slots per schedule row and de-duplicates by slot start (union); flagging in 05-data-model as an open question in Task 12.

## Self-review notes

- Spec coverage: F1 (T5), F3 states/window/cancel (T2/T6/T7/T8), F9 OTP (T3), F10 notifications (T4/T10), W2 lazy identity (T3), W3 booking loop (T6/T7/T8/T9), ADR-0006 jobs (T10), ADR-0010 audit (T3/T5/T7/T8), AC1/AC2-partial/AC3/AC5 (T5/T7/T9 + T12 gate). E2E of the patient portal loop beyond API is Phase 3 territory by design.
- Type consistency: `AppointmentStatus`/`AppointmentSource`/`JobStatus` enum names identical across tasks; `SmsSender` defined once (T4) and consumed by T3/T7/T8/T10 — **executor note: implement Task 4 before Task 3's OTP send, or run T3 with a local stub swapped by T4** (recommended order: T1→T2→T4→T3→T5→T6→T7→T8→T9→T10→T11→T12).
- Task 1 schema gets one amendment (patient `createdByBranchId?`) called out inside Task 5 — apply it in Task 1's migration to keep migrations forward-only.
