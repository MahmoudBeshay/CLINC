# Phase 2 — Clinical (backend + staff UI) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (chosen by user 2026-12-21) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Staff run a full visit day in the browser — check-in/walk-in → vitals/notes/diagnoses → labs → prescription → complete & lock → lab results notify the patient.

**Architecture:** Two new NestJS modules (`visits`, `labs`) beside the existing
`appointments`/`patients` modules; check-in transition extended to open a visit in the same
transaction; lock = app-level guard on `visit.status === 'COMPLETED'` (decision 3). Staff UI =
CSS Modules design shell (decision 6) + 5 screens under `/staff`, all calling the new REST
endpoints with the existing staff bearer token.

**Tech Stack:** NestJS 11, Prisma 6, PostgreSQL 16, Vitest (testcontainer pattern via
`createTestApp()` + `cms_test`), Next.js 15 (CSS Modules, existing `lib/i18n.ts` AR/EN).

**Spec:** `docs/superpowers/specs/2026-12-21-phase2-clinical-design.md` (APPROVED incl. walk-in ruling)

## Global Constraints

- Error shape: `HttpException` with `{ error: { code, message } }` only; never leak stack traces.
- No PHI in logs (pino redaction already configured); clinical content (vitals, notes,
  diagnoses, rx lines) must never be logged — payloads go to `audit_log.after` instead.
- Branch scope comes from the session (`BranchScopeService.visibleBranchIds(staff)` → `'all'` |
  `string[]`); clients never send `branch_id` for scoping. Cross-branch read for doctors is
  allowed on clinical reads per docs/02 notes.
- RBAC: `@UseGuards(StaffJwtGuard, RolesGuard)` + `@Roles(...)`; patient tokens rejected on
  staff routes (portal guard already does this).
- Audit (`auditService.append`): every visit GET, timeline GET, lab result entry, and every
  clinical create/update.
- Money/healthcare invariants: no hard deletes; completed visits immutable (ADR-0010);
  one prescription per visit; one visit per appointment (unique partial index).
- Every task gate: `npx vitest run` (full suite) + `npm run typecheck` clean BEFORE commit.
- No new runtime dependencies in `apps/api`. UI: no new dependencies (CSS Modules + existing i18n).
- Tests use `createTestApp()` + `request` from `test/helpers/test-app.ts`; staff login in tests:
  `POST /api/v1/auth/staff/login {phone, password}` → `res.body.accessToken`.

## Review Focus

1. **Doctor A opens/modifies Doctor B's visit** — every clinical mutation endpoint must reject
   (403/404) for a doctor who is not `visit.doctorId`; UI hides the buttons but the guard is the
   truth. → pinned in Task 3 (foreign-doctor 403 on vitals/notes/diagnosis) + Task 10 sweep.
2. **Double check-in race** — two staff check in the same appointment concurrently; exactly one
   visit may exist (unique partial index on `visit.appointmentId`). → pinned in Task 2.
3. **Walk-in for a doctor of another branch** — REC of branch A opens a walk-in with a doctor
   assigned to branch B → 403/404 (branch scoping of the walk-in endpoint). → pinned in Task 2.
4. **Lab result type mismatch** — numeric entered for a `TEXT` test (or text for `NUMERIC`) →
   422 `lab_result_type_mismatch`; the queue must not allow it. → pinned in Task 8.
5. **Print route with a patient token** — `/staff/visits/{id}/rx` reached with a patient JWT →
   401 (portal-type guard); the print view never renders for non-staff. → pinned in Task 15.

---

### Task 1: Clinical schema + lab catalog seed

**Files:**
- Modify: `apps/api/prisma/schema.prisma`
- Modify: `apps/api/prisma/seed.ts` (lab tests)
- Test: `apps/api/test/schema.test.ts` (extend)

**Interfaces:**
- Produces (Prisma models, used by all later tasks):
  - `Visit { id, branchId, appointmentId? @unique, patientId, doctorId, status VisitStatus, startedAt, completedAt?, vitals Json? }` — `enum VisitStatus { IN_PROGRESS COMPLETED }`; `@@index([branchId, startedAt])`
  - `Diagnosis { id, visitId, text, icd10Code?, isPrimary Boolean @default(false), createdAt }`
  - `ClinicalNote { id, patientId, visitId?, authorId, type ClinicalNoteType, body, createdAt }` — `enum ClinicalNoteType { NOTE CORRECTION }`
  - `LabTest { id, nameAr, nameEn, price Decimal @db.Decimal(10,2), resultType LabResultType, unit?, active Boolean @default(true) }` — `enum LabResultType { NUMERIC TEXT }`
  - `LabOrder { id, visitId, branchId, labTestId, status LabOrderStatus @default(ORDERED), orderedBy, createdAt }` — `enum LabOrderStatus { ORDERED RESULT_READY EXTERNAL }`; `@@index([branchId, status])`
  - `LabResult { id, labOrderId @unique, valueNumeric Decimal? @db.Decimal(10,2), valueText?, enteredBy, enteredAt, source LabResultSource @default(INTERNAL) }` — `enum LabResultSource { INTERNAL EXTERNAL_PDF }`
  - `Prescription { id, visitId @unique, doctorId, notes?, issuedAt? }` · `PrescriptionLine { id, prescriptionId, medication, dose, route, frequency, duration, notes? }`
  - Relations follow docs/05 (visit↔appointment/patient/doctor, diagnosis/note/order/line cascades on visit are plain refs — visits are never hard-deleted).
- Produces (seed): ≥4 `LabTest` rows (e.g. CBC NUMERIC, FBS NUMERIC mg/dL, TSH NUMERIC mIU/L, Urinalysis TEXT) — seeded only when absent (idempotent).

- [ ] **Step 1: Extend `test/schema.test.ts`** — add cases asserting (against `cms_test` after migrate): the 8 tables exist; `visit.appointmentId` has a unique partial index (query `pg_indexes` for name containing `visit_appointmentId`); `prescription.visitId` unique; `lab_result.labOrderId` unique; all tables have `created_at`-style timestamps except where the design says otherwise (`diagnosis`, `clinical_note`, `lab_order`, `lab_result`, `visit` — no `updated_at` needed, matches existing style: add `updatedAt` to `visit`, `lab_test` only).
- [ ] **Step 2: Run to verify failure** — `npx vitest run test/schema.test.ts` — Expected: FAIL (tables missing).
- [ ] **Step 3: Add models + enums to `schema.prisma`** per the block above; generate migration: `npm run prisma:migrate -w @cms/api -- --name phase2_clinical`; apply to dev DB.
- [ ] **Step 4: Seed lab tests** in `seed.ts` (upsert by `nameEn`).
- [ ] **Step 5: Verify** — `npx vitest run test/schema.test.ts` PASS; full `npx vitest run` green; `npm run typecheck` clean.
- [ ] **Step 6: Commit** — `feat(clinical): clinical schema (visit, diagnoses, labs, prescriptions, notes) + lab seed`

---

### Task 2: Open visits — check-in extension + walk-in

**Files:**
- Modify: `apps/api/src/appointments/appointments.service.ts` (changeStatus CHECKED_IN path)
- Create: `apps/api/src/visits/visits.module.ts`, `visits.controller.ts`, `visits.service.ts`, `visits.dto.ts`
- Modify: `apps/api/src/app.module.ts` (import VisitsModule)
- Test: `apps/api/test/visits.test.ts` (new)

**Ruling (plan-level, recorded):** the design's `POST /appointments/{id}/check-in` is
implemented by **extending the existing** `PATCH /appointments/{id}/status` (already the tested
check-in path) to open the visit in the same transaction — no duplicate endpoint. The docs/06
table in Task 16 reflects this.

**Interfaces:**
- Consumes: Task 1 models; `BranchScopeService.visibleBranchIds`; existing
  `changeStatus(principal, id, body)` in `AppointmentsService`.
- Produces (used by Tasks 3–5, 10, 12, 13):
  - `VisitsService.openWalkIn(principal: StaffPrincipal, dto: { patientId: string; doctorId: string; branchId: string }): Promise<VisitDto>`
  - `VisitsService.get(visitId: string, principal: StaffPrincipal): Promise<VisitDetailDto>` — DOC must be `visit.doctorId` (else 404 `visit_not_found`); SA/BA read (BA branch-scoped); writes audit `visit.view`.
  - DTOs: `VisitDto { id, branchId, appointmentId: string|null, patientId, doctorId, status, startedAt, completedAt: Date|null }`; `VisitDetailDto extends VisitDto { patient: {id, fullNameAr, fullNameEn, mobile, dob, gender, bloodType, allergies}, vitals: Vitals|null, diagnoses: DiagnosisDto[], notes: ClinicalNoteDto[] }`; `Vitals { temperatureC?, bpSystolic?, bpDiastolic?, heartRate?, weightKg?, heightCm?, spo2? }` (all `number | undefined`, zod-validated in the DTO).
  - Check-in behavior: staff `PATCH /status` to `CHECKED_IN` → in one Prisma transaction: appointment status + `visit.create` (doctorId=appt.doctorId, branchId=appt.branchId, startedAt=now). A second check-in (any state race) → 409 `visit_already_exists`.
  - Walk-in rules: roles RECEPTIONIST/BRANCH_ADMIN/DOCTOR/SUPER_ADMIN; patient `active`; doctor has a `staffAssignment` in `dto.branchId` (else 404 `doctor_not_in_branch`); caller's visible branches include `dto.branchId` (else 403 `branch_forbidden`); walk-in doctor may only be themselves for role DOCTOR. Audit `visit.open` (walk_in: true).
  - Route: `POST /api/v1/visits` (VisitsController, StaffJwtGuard + RolesGuard).

- [ ] **Step 1: Write failing tests** in `test/visits.test.ts` — staff fixtures (SA, BA-A, DOC-A1, DOC-A2, REC-A; branch a/b; doctors assigned per branch; 1 patient booked with DOC-A1 at branch a):
  - check-in opens a visit: staff REC `PATCH /appointments/{id}/status {status:'checked_in'}` → 200; `prisma.visit.findUnique({where:{appointmentId:id}})` exists, `doctorId` = the appointment's doctor, status `IN_PROGRESS`.
  - double check-in: second `PATCH ... checked_in` (reset appt to `scheduled` first or use a 2nd appointment) → 409 `visit_already_exists`.
  - **race**: two parallel `PATCH` check-in requests on the same appointment → exactly one 200, one 4xx, exactly one visit row.
  - walk-in: REC-A `POST /visits {patientId, doctorId: DOC-A1, branchId:'a'}` → 201; visit exists with `appointmentId: null`.
  - walk-in branch mismatch: REC-A with `branchId:'b'` (doctor assigned to b) → 403 `branch_forbidden`; walk-in with a branch-b doctor while REC in branch a and branchId 'a' → 404 `doctor_not_in_branch`.
  - walk-in by doctor: DOC-A1 may only walk in for themselves (`doctorId: DOC-A2` → 403).
  - DOC cannot check-in (existing behavior, keep): DOC `PATCH status checked_in` → 403.
- [ ] **Step 2: Run — Expected FAIL** (routes/models absent).
- [ ] **Step 3: Implement** — extend `changeStatus` CHECKED_IN branch with the transaction; create `visits` module (service/controller/dto) per interfaces; register in app.module.
- [ ] **Step 4: Verify** — `npx vitest run test/visits.test.ts` PASS; full suite green; typecheck clean.
- [ ] **Step 5: Commit** — `feat(clinical): open visits on check-in + walk-in endpoint`

---

### Task 3: Visit content — vitals, notes, diagnoses (in_progress only)

**Files:**
- Modify: `apps/api/src/visits/visits.service.ts`, `visits.controller.ts`, `visits.dto.ts`
- Test: `apps/api/test/visits.test.ts` (extend)

**Interfaces:**
- Consumes: Task 2 `VisitsService.get` + `VisitDetailDto`.
- Produces:
  - `VisitsService.updateVitals(visitId, vitals: Vitals, principal): Promise<VisitDetailDto>`
  - `VisitsService.addNote(visitId, body: { type: 'note'|'correction'; body: string }, principal): Promise<ClinicalNoteDto>` (type `correction` rules arrive in Task 4; here only `note` while in_progress)
  - `VisitsService.addDiagnosis(visitId, dto: { text: string; icd10Code?: string; isPrimary?: boolean }, principal): Promise<DiagnosisDto>` — adding a new primary demotes existing primaries in a transaction.
  - `VisitsService.removeDiagnosis(visitId, diagnosisId, principal)` — in_progress only.
  - Routes: `PATCH /visits/{id}/vitals`, `POST /visits/{id}/notes`, `POST /visits/{id}/diagnoses`, `DELETE /visits/{id}/diagnoses/{did}`.
  - Guard chain (every mutation): visit exists (404) → **status COMPLETED → 409 `visit_completed`** → role check: vitals/notes/diagnoses = SUPER_ADMIN or (DOCTOR and `visit.doctorId === principal.userId`) else 403 `visit_foreign` / BA+REC 403 `forbidden` (authoring is DOC/SA only — approved ruling). Audit per action (`visit.vitals_updated`, `visit.note_added`, `visit.diagnosis_added`, `visit.diagnosis_removed`).
- [ ] **Step 1: Failing tests** — doctor-own: each of the 4 operations 200 on an `IN_PROGRESS` visit; **foreign doctor** (DOC-A2 on DOC-A1's visit): all four → 403 `visit_foreign`; **BA and REC** → 403; new primary demotes old primary (assert `isPrimary` flags); vitals validation: `{temperatureC: -50}` → 400 (zod range), missing all fields → 400.
- [ ] **Step 2: Run — Expected FAIL.**
- [ ] **Step 3: Implement** per interfaces (zod in DTO: numbers positive/bounded — temp 25–45, bp 50–300, hr 20–300, weight 1–400, height 30–250, spo2 50–100).
- [ ] **Step 4: Verify** — task tests + full suite + typecheck.
- [ ] **Step 5: Commit** — `feat(clinical): visit vitals, notes, diagnoses with authoring guards`

---

### Task 4: Complete → lock + correction notes

**Files:**
- Modify: `apps/api/src/visits/visits.service.ts`, `visits.controller.ts`
- Test: `apps/api/test/visits.test.ts` (extend)

**Interfaces:**
- Consumes: Tasks 2–3.
- Produces:
  - `VisitsService.complete(visitId, principal): Promise<VisitDetailDto>` — DOC (own)/SA; transaction: visit → `COMPLETED` + `completedAt` + `prescription.issuedAt` (if exists) + appointment → `COMPLETED` (if `appointmentId`). Second complete → 409 `visit_completed`. Audit `visit.completed`.
  - `VisitsService.addCorrection(visitId, body: { body: string }, principal)` — DOC (own)/SA, **allowed only when COMPLETED** (409 `visit_in_progress` if not completed yet); creates `ClinicalNote {type:'CORRECTION', authorId}`; audit `visit.correction_added`. (Corrections are the only post-lock clinical write, ADR-0010.)
  - Routes: `POST /visits/{id}/complete`, `POST /visits/{id}/corrections`.
  - **Lock enforcement:** after COMPLETED, `updateVitals`/`addNote('note')`/`addDiagnosis`/`removeDiagnosis` and (Task 5) prescription writes all return 409 `visit_completed` — implement as the shared guard from Task 3.
- [ ] **Step 1: Failing tests** — complete: 200; appointment row is `COMPLETED`; every Task-3 mutation after → 409 `visit_completed`; second complete → 409; correction on in_progress visit → 409 `visit_in_progress`; correction after complete → 201 (note row `type CORRECTION`, author = doctor); foreign doctor complete → 403; REC complete → 403.
- [ ] **Step 2: Run — Expected FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** — task tests + full suite + typecheck.
- [ ] **Step 5: Commit** — `feat(clinical): complete visit locks record; correction notes (ADR-0010)`

---

### Task 5: Prescriptions

**Files:**
- Modify: `apps/api/src/visits/visits.service.ts`, `visits.controller.ts`, `visits.dto.ts`
- Test: `apps/api/test/prescriptions.test.ts` (new)

**Interfaces:**
- Consumes: Tasks 2–4 (lock guard).
- Produces:
  - `VisitsService.savePrescription(visitId, dto: { notes?: string; lines: RxLineDto[] }, principal): Promise<PrescriptionDto>` — creates prescription (lazy, `doctorId = visit.doctorId`) or **replaces all lines** (deleteMany + createMany, in_progress only). Roles: DOCTOR (own) only — **SA included? No: matrix "Write prescriptions" = DOC only** (SA `—`); SA gets 403. Audit `prescription.saved`.
  - `VisitsService.getPrescription(visitId, principal): Promise<PrescriptionDto | null>` — SA / BA (B) / DOC (own); read always (incl. locked).
  - Routes: `GET /visits/{id}/prescription`, `POST /visits/{id}/prescription`.
  - `RxLineDto { medication: string(1..200), dose: string(1..100), route: string(1..100), frequency: string(1..100), duration: string(1..100), notes?: string }`; `PrescriptionDto { id, visitId, doctorId, notes, issuedAt, lines: RxLineDto[] }`.
- [ ] **Step 1: Failing tests** — DOC saves 2 lines → 201; GET returns them; replace lines (save 1 line) → 1 line; after complete → 409 `visit_completed`; BA GET → 200 (read), BA POST → 403; REC both → 403; SA GET → 200, SA POST → 403; empty `lines: []` → 400; line with 201-char medication → 400.
- [ ] **Step 2: Run — Expected FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** — task tests + full suite + typecheck.
- [ ] **Step 5: Commit** — `feat(clinical): e-prescription (one per visit, doctor-only writes, locked after complete)`

---

### Task 6: Lab catalog CRUD

**Files:**
- Create: `apps/api/src/labs/labs.module.ts`, `labs.controller.ts`, `labs.service.ts`, `labs.dto.ts`
- Modify: `apps/api/src/app.module.ts`
- Test: `apps/api/test/labs.test.ts` (new)

**Interfaces:**
- Consumes: Task 1 `LabTest`.
- Produces (used by Tasks 7, 8, 14):
  - `GET /lab-tests?search=` → `LabTestDto[]` (active only; search on nameAr/nameEn) — SA/BA/DOC (read for ordering).
  - `POST /lab-tests` { nameAr, nameEn, price, resultType, unit? } → SA/BA only.
  - `PATCH /lab-tests/{id}` (partial incl. `active: false`) → SA/BA only. Deactivation only (no delete).
  - `LabTestDto { id, nameAr, nameEn, price: string, resultType, unit: string|null, active }` (price serialized as string — numeric money rule).
- [ ] **Step 1: Failing tests** — SA/BA create+patch 200/200; REC/DOC create → 403; search matches nameAr Arabic substring; `price: "12.50"`; DOC GET list 200; deactivated test excluded from GET.
- [ ] **Step 2: Run — Expected FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** — task tests + full suite + typecheck.
- [ ] **Step 5: Commit** — `feat(clinical): lab catalog CRUD (SA/BA, deactivation, search)`

---

### Task 7: Order labs from a visit

**Files:**
- Modify: `apps/api/src/labs/labs.controller.ts`, `labs.service.ts`
- Test: `apps/api/test/labs.test.ts` (extend)

**Interfaces:**
- Consumes: Task 6 catalog, Task 2 visits.
- Produces:
  - `POST /labs/orders` { visitId, labTestId } → **DOCTOR (own visit) only** (matrix: SA `—` too) → 201 `LabOrderDto`; visit must be `IN_PROGRESS` (409 `visit_completed`); labTest active (404 `lab_test_inactive`); audit `lab.ordered`.
  - `LabOrderDto { id, visitId, branchId, labTestId, status, orderedBy, createdAt, test?: LabTestDto, patientName?: string, result?: LabResultDto|null }`
  - `LabResultDto { valueNumeric: string|null, valueText: string|null, enteredBy, enteredAt, source }`
- [ ] **Step 1: Failing tests** — DOC orders on own in_progress visit → 201; REC → 403; SA → 403; foreign doctor → 403 `visit_foreign`; on completed visit → 409; inactive test → 404.
- [ ] **Step 2: Run — Expected FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** — task tests + full suite + typecheck.
- [ ] **Step 5: Commit** — `feat(clinical): order labs from a visit (doctor-only)`

---

### Task 8: Lab work queue + result entry + patient notification

**Files:**
- Modify: `apps/api/src/labs/labs.controller.ts`, `labs.service.ts`, `labs.dto.ts`
- Test: `apps/api/test/labs.test.ts` (extend)

**Interfaces:**
- Consumes: Tasks 6–7, `NotificationService.notify(userId, type, payload)`, `auditService`.
- Produces:
  - `GET /labs/queue?status=ordered|result_ready` → `LabOrderDto[]` (with `test` + patient name) — SA (all) / BA,REC (B) / DOC (all); branch scope via caller's visible branches; ordered by `createdAt`.
  - `POST /labs/orders/{id}/result` { valueNumeric?: number; valueText?: string } → SA / BA(B) / REC(B) / DOC; order must be `ORDERED` (409 `lab_result_exists`); **type check vs `test.resultType`** (422 `lab_result_type_mismatch`); creates `LabResult` + order → `RESULT_READY`; **notify patient**: if the patient has a portal user (`user.phone === patient.mobile` with `isPatientAccount`), `notify(userId, 'lab_result', { labOrderId, testNameEn, unit })`; audit `lab.result_entered` (patient id in `after` is fine — audit is the restricted store).
- [ ] **Step 1: Failing tests** — queue returns the ordered lab for BA-A (branch b's labs invisible); result entry: numeric on NUMERIC test → 201 + `LabResult` row + order `RESULT_READY` + **notification rows** (in_app + sms for the patient's user, type `lab_result`); patient without portal account → entry succeeds, zero notification rows; **type mismatch** (valueText on NUMERIC) → 422; second entry → 409; REC branch b on branch a order → 404.
  - Fixtures: patient whose portal user exists (create user row `isPatientAccount: true`, phone = patient.mobile).
- [ ] **Step 2: Run — Expected FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** — task tests + full suite + typecheck.
- [ ] **Step 5: Commit** — `feat(clinical): lab queue, result entry with type check, patient notification`

---

### Task 9: Patient 360 timeline

**Files:**
- Modify: `apps/api/src/patients/patients.controller.ts`, `patients.service.ts`
- Test: `apps/api/test/timeline.test.ts` (new)

**Interfaces:**
- Consumes: Tasks 1–8 (all clinical models).
- Produces:
  - `GET /patients/{id}/timeline` → `TimelineDto` — SA / BA (B: patient reachable via their branch) / DOC (any patient — cross-branch read per docs/02 notes); **REC 403** (ruling); writes audit `patient.timeline_viewed` (entityType `patient`); 404 `patient_not_found` when missing/inactive-hidden for non-allowed.
  - `TimelineDto { patient: {id, fullNameAr, fullNameEn, mobile, dob, gender, bloodType, allergies, active}, entries: TimelineEntry[] }` sorted by `at` desc, where `TimelineEntry` is one of:
    `{ kind:'visit', at, visitId, branchId, doctorName, status, vitals, diagnoses, notes, appointmentId }` ·
    `{ kind:'lab', at, labOrderId, testNameAr, testNameEn, status, result }` ·
    `{ kind:'prescription', at, visitId, doctorName, lines, issuedAt }`.
- [ ] **Step 1: Failing tests** — seed: patient with a completed visit (diagnoses+notes+rx) + one lab order+result at branch a and a visit at branch b (cross-branch); DOC-A sees BOTH branch entries (cross-branch read), BA-A sees branch-a entries only, BA-B branch-b only, REC → 403, SA sees all; audit row count +1 per staff GET; patient with no clinical data → `entries: []`.
- [ ] **Step 2: Run — Expected FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** — task tests + full suite + typecheck.
- [ ] **Step 5: Commit** — `feat(clinical): patient 360 timeline (cross-branch for doctors, audited)`

---

### Task 10: RBAC sweep for all clinical endpoints

**Files:**
- Test: `apps/api/test/rbac.test.ts` (extend)

**Interfaces:**
- Consumes: all endpoints from Tasks 2–9.
- Produces: nothing (test-only).

- [ ] **Step 1: Extend the sweep** — for each clinical route × role (SA, BA-A, DOC-A1, REC-A): matrix from docs/02 + design rulings (walk-in REC/BA/DOC/SA; authoring DOC/SA; rx write DOC only; lab order DOC only; lab result SA/BA/REC/DOC; catalog SA/BA + read; timeline SA/BA/DOC). Expectations: allowed → 2xx/400/404/409 (NOT 403); denied → 403 or 404. Use a shared in_progress visit fixture (doctor A1) + one lab order + one catalog entry. Include branch-isolation rows: BA-B/DOC-B against branch-a visit → 404.
- [ ] **Step 2: Run** — `npx vitest run test/rbac.test.ts` — Expected: PASS (fix any endpoint gaps found — that's the point of the sweep).
- [ ] **Step 3: Full suite + typecheck.**
- [ ] **Step 4: Commit** — `test(clinical): RBAC + branch sweep over all clinical endpoints`

---

### Task 11: UI design shell + restyle existing pages

**Files:**
- Create: `apps/web/src/styles/globals.css` (design tokens: CSS custom properties — `--color-bg #f7f8fa`, `--color-surface #fff`, `--color-primary #0f766e` (teal), `--color-danger #b91c1c`, `--color-text #1f2937`, `--radius 10px`, spacing scale; base element styles; `.btn`, `.card`, `.input`, `.label`, `.table`, `.badge` utility classes — RTL-first with logical properties `margin-inline-start` etc.)
- Modify: `apps/web/src/app/layout.tsx` (import globals.css; `dir` from locale), `src/lib/i18n.ts` (add clinical keys — see step 3)
- Modify (restyle, no behavior change): `src/app/page.tsx`, `src/app/staff/login/page.tsx`, `src/app/patient/login/page.tsx`, `src/app/patient/page.tsx`, `src/app/staff/page.tsx` (→ becomes a link hub for now; Task 12 replaces it)

**Interfaces:**
- Produces: the class vocabulary every later UI task uses (`.card`, `.btn`, `.btn-primary`, `.btn-danger`, `.input`, `.label`, `.table`, `.badge`, `.badge-{ok,warn,bad}`) + i18n keys.
- [ ] **Step 1: Write `globals.css`** with tokens + utility classes (no framework).
- [ ] **Step 2: Wire into root layout** — import css; `document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr'` (existing locale state — check `language-provider.tsx` before touching).
- [ ] **Step 3: Extend `lib/i18n.ts`** with the clinical keys both languages: `today, appointments, walkIn, checkIn, noShow, complete, completeVisit, vitals, temperature, bp, heartRate, weight, height, spo2, notes, addNote, diagnoses, addDiagnosis, primary, icd10, orderLabs, labs, labQueue, enterResult, catalog, prescription, medication, dose, route, frequency, duration, print, patient360, history, allergies, status, inProgress, completed, correction, addCorrection, saved, actions, openVisit, searchPatient` (ar values in the plan executor's own Arabic — must be natural clinic Arabic, EN mirror above).
- [ ] **Step 4: Restyle the 5 pages** using the classes (login cards centered on tinted bg; patient portal cards/table; staff page = simple links to dashboard/labs/catalog for now).
- [ ] **Step 5: Verify** — `npm run typecheck` clean; `npm run build -w @cms/web` succeeds; **manual**: `docker compose restart web` then open `http://localhost:3000` (EN + AR toggle) — log the look in the commit message. (API container already has the endpoints from Tasks 2–10.)
- [ ] **Step 6: Commit** — `feat(web): design shell (tokens, RTL, shared classes) + restyled existing pages`

---

### Task 12: Staff appointments dashboard (today + actions + walk-in)

**Files:**
- Create: `apps/web/src/lib/staff-api.ts` (staff API client: `todayList()`, `setAppointmentStatus(id, status)`, `createWalkInVisit({patientId, doctorId, branchId})`, `searchPatients(q)`, `doctors(branchId?)` — bearer from existing `apiFetch` in `lib/api.ts`; add `getRefreshedAccessToken` reuse, not a rewrite)
- Replace: `apps/web/src/app/staff/page.tsx` — today's appointments table (time, patient name+phone, doctor, status badge, action buttons)
- Create: `apps/web/src/app/staff/visits/new/page.tsx` — walk-in form (patient search box → select, doctor select, branch select (BA: their branches; SA: all; REC: their branch))
- Modify: `src/lib/i18n.ts` (missing keys)

**Interfaces:**
- Consumes: `GET /appointments/today` (existing), `PATCH /appointments/{id}/status` (existing — check-in now returns the visit), `POST /visits` (Task 2), `GET /patients?search=` (existing).
- Produces: after check-in the row links to `/staff/visits/{visitId}` (check-in response must carry the new visit id — **if it doesn't, extend the API response in this task**: add `visitId` to the status-change response when a visit opened — small API change + one test).
- [ ] **Step 1: (only if needed) API: check-in response includes `visitId`** — extend `changeStatus` return + test asserting `res.body.data.visitId` present on check-in.
- [ ] **Step 2: Write `staff-api.ts`** + walk-in page.
- [ ] **Step 3: Build the dashboard** — fetch `/appointments/today`; status badges (scheduled/checked_in/completed/cancelled/no_show); actions: Check-in (scheduled), No-show (scheduled/checked_in), Open visit (checked_in → link). Doctor role: filter to own doctor (`?doctorId=` if the endpoint supports it, else client-side filter). Walk-in button top-right.
- [ ] **Step 4: Verify** — typecheck + web build; manual in compose stack: log in as REC (+201001000004 / Dev-Only-Password-123!), check in the seeded patient's appointment → visit opens → link works; open a walk-in visit for the dev patient.
- [ ] **Step 5: Commit** — `feat(web): staff appointments dashboard (today, check-in, no-show, walk-in)`

---

### Task 13: Visit screen (360 + clinical content + complete)

**Files:**
- Create: `apps/web/src/app/staff/visits/[id]/page.tsx`
- Modify: `src/lib/staff-api.ts` (visit endpoints: `getVisit`, `updateVitals`, `addNote`, `addDiagnosis`, `removeDiagnosis`, `completeVisit`, `addCorrection`, `getTimeline`), `src/lib/i18n.ts`

**Interfaces:**
- Consumes: Tasks 3–5, 9 endpoints.
- Produces: the visit screen — left: patient 360 card (allergies highlighted, timeline entries list) from `GET /patients/{id}/timeline`; right: vitals form (7 numeric fields, save), notes list + add, diagnoses list (primary ★, add/remove), "Order labs" list (catalog search + add → Task 7 endpoint), prescription editor (lines table + add/edit line, notes, save), sticky **Complete** button (confirm dialog → `POST /visits/{id}/complete` → reload read-only). Completed visits: all forms disabled, corrections box shown. Role gating in UI: DOC sees authoring; BA/REC read-only (hide mutation controls).
- [ ] **Step 1: Extend `staff-api.ts`** with the 8 visit functions (typed against the API response shapes from Tasks 3–5, 9).
- [ ] **Step 2: Build the page** per the layout above; error toasts reuse existing pattern (inline `<p class="badge badge-bad">`).
- [ ] **Step 3: Verify** — typecheck + web build; manual: full visit on the dev patient — vitals → note → 2 diagnoses (primary toggling) → order CBC → save 2-line prescription → **Complete** → page goes read-only → add correction note. Then in a second tab as REC: visit is read-only (no mutation controls).
- [ ] **Step 4: Commit** — `feat(web): visit screen (360, vitals, notes, diagnoses, labs, rx, complete+lock)`

---

### Task 14: Labs screens (queue + results + catalog)

**Files:**
- Create: `apps/web/src/app/staff/labs/page.tsx`, `apps/web/src/app/staff/labs/catalog/page.tsx`
- Modify: `src/lib/staff-api.ts` (queue, enterResult, catalog CRUD), nav in `staff/layout.tsx`
- [ ] **Step 1: Queue page** — two sections (ordered / result ready), rows: patient, test, ordered date, doctor; "Enter result" inline form (numeric input + unit or text input, chosen by `test.resultType`).
- [ ] **Step 2: Catalog page** (BA/SA only — hide nav link otherwise) — table + create form + inline edit (price, names, unit) + deactivate toggle.
- [ ] **Step 3: Verify** — typecheck + web build; manual: as REC enter CBC result (numeric) → appears in "result ready"; as BA open catalog, add a test, deactivate it; try text result on a numeric test → 422 surfaces (message shown, not a crash).
- [ ] **Step 4: Commit** — `feat(web): lab work queue, result entry, catalog management`

---

### Task 15: Prescription print view (AR/EN)

**Files:**
- Create: `apps/web/src/app/staff/visits/[id]/rx/page.tsx` (+ `rx.module.css` print styles)
- Modify: `src/app/staff/visits/[id]/page.tsx` (Print button → `/staff/visits/{id}/rx?lang=ar|en`)

**Interfaces:**
- Consumes: `GET /visits/{id}/prescription` + patient name/phone from visit detail.
- Produces: print page — clinic header (name from i18n), patient (name, DOB, phone), doctor name, date; lines table (medication, dose, route, frequency, duration); doctor signature line; **AR renders `dir=rtl`** using `nameAr`/Arabic labels from the i18n dict; `@media print` hides nav; auto `window.print()` on load (client-side `useEffect`).
- [ ] **Step 1: Build the print page** (server component reading `?lang`, fetching via existing token cookie-free client wrapper — keep it a client component for token access, matching existing pages).
- [ ] **Step 2: **Guard check (Review Focus 5): the page is under `/staff` (StaffJwtGuard-equivalent client redirect) AND calls a staff-guarded API — verify with a **patient token**: curl the API `GET /visits/{id}/prescription` with a patient JWT → 401 (assert in `test/prescriptions.test.ts`: patient-token 401 on the rx GET).
- [ ] **Step 3: Verify** — typecheck + web build + that API test; manual: print a completed visit's rx in AR and EN (screenshot both to `docs/` only if the user wants — default: don't commit screenshots).
- [ ] **Step 4: Commit** — `feat(web): prescription print view (AR/EN, print CSS)`

---

### Task 16: Phase 2 gate live + docs + roadmap + Obsidian

**Files:**
- Modify: `docs/06-api-design.md` (Clinical section: all Task 2–9 endpoints incl. the check-in extension note), `docs/05-data-model.md` (column naming if drifted — camelCase), `docs/10-roadmap.md` (Phase 2 status + **UI scope lines for each phase** — the gap fix agreed 2026-12-21), `.env.example` (no new vars expected — verify)
- Obsidian: append "Updated (Phase 2)" entries to `Home`, `Product Requirements`, `Architecture`, `Database Design`, `API Design`
- [ ] **Step 1: Full suite + typecheck + web build** — all green, record counts.
- [ ] **Step 2: Live gate (compose stack)** — as documented in the design's Definition of done: seed fresh (docker compose exec api npm run prisma:seed), REC checks in the dev patient → visit → vitals/notes/diagnoses → order CBC + FBS → 2-line prescription → **complete** (then attempt a mutation → 409 shown) → **print AR + EN** → enter CBC result → assert notification rows (psql: `select channel, type from notification where type='lab_result'`) → patient portal login → (result visibility is Phase 3 — assert the notification row only).
- [ ] **Step 3: Docs** — 06 endpoints table (exact paths/access), 05 naming check, 10-roadmap Phase 2 done + UI lines:
  - Phase 1 (done): + "staff appointment dashboard + design shell" (delivered in Phase 2 tasks 11–12 — note cross-reference)
  - Phase 2: "staff clinical UI (visit screen, labs, print)"
  - Phase 3: "reports + chat + billing UI, patient portal results view"
- [ ] **Step 4: Obsidian** appends (append-only, short "Updated" entries + source pointers).
- [ ] **Step 5: Graph** — `C:/Python313/python.exe -m graphify update .`
- [ ] **Step 6: Commit** — `docs: Phase 2 complete (roadmap, API design, data model, UI scope lines) + Obsidian`

---

## Execution notes

- Working branch: `feature/phase2-clinical` from `main` (never main directly).
- Per task: TDD RED→GREEN watched, full suite + typecheck before commit, one commit per task (Task 11 may be two: shell + restyle).
- Windows/Prisma DLL: kill stray `dist/main.js` node processes before `prisma generate` (known orphan pattern).
- The compose stack is the manual-verification env for UI tasks; keep it running across Tasks 11–15 (`docker compose up -d`).
