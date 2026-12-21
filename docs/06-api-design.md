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
| GET    | /patients/{id}/timeline   | DOC/BA — **access logged** (visits, labs, rx, invoices) |
| GET    | /me/patient               | PAT (self)                                              |

## Appointments

| Method | Path                                     | Access                                                      |
| ------ | ---------------------------------------- | ----------------------------------------------------------- |
| GET    | /doctors/{id}/availability?date=&branch= | staff + PAT                                                 |
| POST   | /appointments                            | REC/BA / PAT (self)                                         |
| GET    | /appointments?date=&branch=              | staff (branch) / PAT (self)                                 |
| PATCH  | /appointments/{id}/status                | REC/BA (checkin, no_show, cancel) / PAT (self-cancel rules) |
| GET    | /appointments/today                      | REC/BA/DOC (branch)                                         |
| GET    | /me/patient                              | PAT (self)                                                  |
| GET    | /me/appointments?from=&to=               | PAT (self only — other patients 404)                        |
| GET    | /doctors                                 | **public** (patient booking catalog; optional `?branch=`)   |

## Implemented error codes (Phase 1)

`unauthorized`, `forbidden`, `not_found`, `validation_failed` (Phase 0) plus: `otp_invalid`,
`otp_rate_limited`, `not_a_patient`, `patient_phone_taken`, `patient_not_active`,
`date_out_of_window`, `slot_not_available`, `slot_taken` (409), `invalid_transition`,
`completed_in_phase2`, `cancellation_too_late` (422).

## Clinical

| Method | Path                                                  | Access                                 |
| ------ | ----------------------------------------------------- | -------------------------------------- |
| POST   | /visits (from check-in)                               | REC/BA                                 |
| GET    | /visits/{id}                                          | DOC/BA                                 |
| PATCH  | /visits/{id}                                          | DOC (own, while in_progress)           |
| POST   | /visits/{id}/complete                                 | DOC (locks)                            |
| POST   | /visits/{id}/diagnoses · /lab-orders · /prescriptions | DOC                                    |
| POST   | /lab-orders/{id}/result                               | BA/REC/DOC (branch) — notifies patient |
| GET    | /prescriptions/{id}.pdf                               | bearer → AR/EN PDF                     |
| POST   | /patients/{id}/clinical-notes                         | DOC (correction/note)                  |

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
