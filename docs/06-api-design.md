# API Design

REST + OpenAPI (generated from NestJS decorators). Base: `/api/v1`. Auth: `Authorization: Bearer <access>`.
Patient endpoints require a patient-type token; staff endpoints require staff role + (where marked) branch scope.
Branch scope: server injects the caller's `branch_id` — clients never set it.

Conventions:

- Errors: `{ "error": { "code": "slot_taken", "message": "...", "details": {} } }` with correct HTTP status.
- Pagination: `?page=&per_page=` → `{ data, meta: { page, total } }`.
- Idempotency: booking/payment accept optional `Idempotency-Key`.
- All list/create/update of clinical data writes an `audit_log` row.

## Auth

| Method | Path                              | Notes                                           |
| ------ | --------------------------------- | ----------------------------------------------- |
| POST   | /auth/staff/login                 | email/phone + password → tokens                 |
| POST   | /auth/staff/refresh               | rotate refresh                                  |
| POST   | /auth/staff/logout                | revoke refresh                                  |
| POST   | /auth/staff/totp/enable · /verify | admin 2FA                                       |
| POST   | /auth/patient/otp/request         | phone → send code (rate-limited)                |
| POST   | /auth/patient/otp/verify          | code → tokens (creates patient identity lazily) |

## Branches & administration

| Method | Path                               | Access                          |
| -------- | ---------------------------------- | ------------------------------- |
| GET      | /branches                          | SA (staff) · **public** (catalog) |
| GET/POST | /branches                          | SA                              |
| PATCH    | /branches/{id}                     | SA (BA: own branch tax/contact) |
| GET/POST | /staff · PATCH /staff/{id}         | SA / BA(branch)                 |
| GET/POST | /doctors · PATCH /doctors/{id}     | SA / BA                         |
| GET/PUT  | /doctors/{id}/schedule             | SA / BA                         |
| GET/POST | /lab-tests · PATCH /lab-tests/{id} | SA / BA                         |

## Patients

| Method | Path                      | Access                                                  |
| ------ | ------------------------- | ------------------------------------------------------- |
| GET    | /patients?search=&branch= | REC/BA/DOC (branch)                                     |
| POST   | /patients                 | REC/BA                                                  |
| GET    | /patients/{id}            | REC/BA/DOC (branch) — **access logged**                 |
| PATCH  | /patients/{id}            | REC/BA                                                  |
| POST   | /patients/{id}/deactivate | SA/BA                                                   |
| GET    | /patients/{id}/timeline   | SA/BA(branch)/DOC — REC 403, **access logged** (visits, labs, rx) |
| GET    | /me/patient               | PAT (self)                                              |

## Appointments

| Method | Path                                     | Access                                                      |
| ------ | ---------------------------------------- | ----------------------------------------------------------- |
| GET    | /doctors/{id}/availability?date=&branch= | staff + PAT                                                 |
| POST   | /appointments                            | REC/BA / PAT (self)                                         |
| GET    | /appointments?date=&branch=              | staff (branch) / PAT (self)                                 |
| PATCH  | /appointments/{id}/status                | REC/BA (checkin, no_show, cancel) / PAT (self-cancel rules) — **check-in (CHECKED_IN) creates the visit in the same transaction and the response now carries `data.visitId`** (second check-in → 409) |
| GET    | /appointments/today                      | REC/BA/DOC (branch) — rows include `patient{fullNameAr,mobile}`, `doctor{userId, user.fullName}`, `visit{id}` (Open-visit link for checked-in rows) |
| GET    | /me/patient                              | PAT (self)                                                  |
| GET    | /me/appointments?from=&to=               | PAT (self only — other patients 404)                        |
| GET    | /doctors                                 | **public** (patient booking catalog; optional `?branch=`)   |

## Implemented error codes (Phase 1)

`unauthorized`, `forbidden`, `not_found`, `validation_failed` (Phase 0) plus: `otp_invalid`,
`otp_rate_limited`, `not_a_patient`, `patient_phone_taken`, `patient_not_active`,
`date_out_of_window`, `slot_not_available`, `slot_taken` (409), `invalid_transition`,
`completed_in_phase2`, `cancellation_too_late` (422).

## Clinical (implemented — Phase 2)

Visit-content mutations share one guard chain: 404 `visit_not_found` → 409 `visit_completed` →
403 (`visit_foreign` for a doctor who doesn't own the visit, `forbidden` for non-authoring roles).

| Method | Path                                                  | Access                                 |
| ------ | ----------------------------------------------------- | -------------------------------------- |
| POST   | /visits (walk-in: `patientId`, `doctorId` (user id), `branchId`) | REC/BA/DOC/SA — branch must be in caller's scope; DOC may only pick themselves |
| GET    | /visits/{id}                                          | DOC (own) / BA (branch) / SA — cross-scope reads 404, **access logged** (`visit.view`) |
| PATCH  | /visits/{id}/vitals                                   | DOC (own) / SA, while in_progress (merge; range-checked fields) |
| POST   | /visits/{id}/notes                                    | DOC (own) / SA, while in_progress (`type:note` only) |
| POST   | /visits/{id}/diagnoses                                | DOC (own) / SA, while in_progress — a new primary demotes the current one |
| DELETE | /visits/{id}/diagnoses/{diagnosisId}                  | DOC (own) / SA, while in_progress (real delete; locked after complete) |
| POST   | /visits/{id}/complete                                 | DOC (own) / SA — visit → COMPLETED (ADR-0010), stamps `prescription.issuedAt`, closes the appointment; repeat → 409 |
| POST   | /visits/{id}/corrections                              | DOC (own) / SA, **only after** complete (409 `visit_in_progress` while open) — attributed `clinical_note` of type CORRECTION, the only post-lock clinical write |
| GET    | /visits/{id}/prescription                             | DOC (own) / BA (branch) / SA — **access logged**; `data: null` while unsaved; readable after complete |
| POST   | /visits/{id}/prescription                             | **DOC (own) only** (SA/BA/REC 403) — one prescription per visit; every save replaces ALL lines; `notes` updated only when provided |
| GET    | /lab-tests?search=                                    | SA/BA/DOC — active only, clinic-wide (no branch scope) |
| POST   | /lab-tests                                            | SA/BA                                    |
| PATCH  | /lab-tests/{id}                                       | SA/BA — deactivation via `active:false` (no delete) |
| POST   | /labs/orders (`visitId`, `labTestId`)                 | **DOC (own in_progress visit) only** — 404 visit/test, 409 visit_completed, else 403 |
| GET    | /labs/queue?status=ordered\|result_ready              | SA/DOC (all branches) · BA/REC (own branch) |
| POST   | /labs/orders/{id}/result                              | SA / BA(B) / REC(B) / DOC — 409 `lab_result_exists`, 422 `lab_result_type_mismatch`; notifies the patient (in-app + SMS rows, best-effort) |

Printing: no dedicated PDF endpoint — the web app renders a print-ready AR/EN sheet at
`/staff/visits/{id}/rx?lang=ar\|en` (rtl/ltr; browser print → PDF).

Phase 2 error codes: `visit_not_found`, `visit_completed` (409), `visit_in_progress` (409),
`visit_foreign` (403), `diagnosis_not_found`, `vitals_empty`, `patient_not_found`,
`patient_inactive` (422), `doctor_not_found`, `doctor_not_in_branch`, `branch_forbidden`,
`lab_test_inactive`, `lab_result_exists` (409), `lab_result_type_mismatch` (422).

## Billing

| Method   | Path                          | Access                 |
| -------- | ----------------------------- | ---------------------- |
| GET/POST | /invoices                     | REC/BA                 |
| GET      | /invoices/{id}                | REC/BA / PAT(self)     |
| PATCH    | /invoices/{id}                | REC/BA (open only)     |
| POST     | /invoices/{id}/payments       | REC/BA                 |
| POST     | /invoices/{id}/void · /refund | SA/BA                  |
| GET      | /invoices/{id}.pdf            | bearer → AR/EN receipt |

## Reports

| Method | Path                                                | Access     |
| ------ | --------------------------------------------------- | ---------- |
| GET    | /reports/revenue?branch=&from=&to=                  | SA/BA      |
| GET    | /reports/by-doctor · /reports/unpaid · /reports/lab | SA/BA      |
| GET    | any + `?format=csv`                                 | CSV export |

## Chat

| Method | Path                                    | Access                  |
| ------ | --------------------------------------- | ----------------------- |
| GET    | /chat/threads (staff) / /chat/me (PAT)  | staff(inbox)/PAT        |
| GET    | /chat/threads/{id}/messages             | staff(inbox)/PAT(self)  |
| POST   | /chat/threads/{id}/messages             | staff/PAT (also via WS) |
| POST   | /chat/files (multipart) → presigned key | staff/PAT               |

## Notifications

| Method | Path                     |
| ------ | ------------------------ |
| GET    | /notifications (self)    |
| POST   | /notifications/{id}/read |

## WebSocket (same origin, JWT-authed)

- `chat:send { threadId, body, fileKey? }` → persist + fan-out
- `chat:msg { threadId, message }` (to recipients)
- `chat:typing { threadId }` (ephemeral)
- `appt:update { appointmentId, status }` (staff day-view live updates — optional nicety)

## Open items

- Payment gateway endpoints (Phase 4) will live under `/payments/gateway/*` — no schema impact now.
