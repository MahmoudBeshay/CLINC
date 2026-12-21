# Data Model — ERD & Schema Proposal

Single PostgreSQL instance. Conventions: `uuid` PKs, `created_at`/`updated_at` timestamptz on all
rows, `created_by`/`updated_by` where meaningful. Branch-scoped tables carry `branch_id`.
Clinical tables are **append-only in practice** (no destructive app writes; see ADR-0010).

> **Implemented column naming (Phase 0/1):** DB columns are the quoted camelCase Prisma field
> names (`createdAt`, `branchId` …) — established by the Phase 0 init migration and used
> throughout the ORM; the snake_case spellings in this doc are descriptive, not literal DDL.
> Phase 1 tables (`patient`, `otp_code`, `appointment`, `job`, `notification`) ship as designed,
> incl. the partial unique index `appointment_slot_claim` on
> `appointment(doctorId, slotStart) WHERE status IN ('SCHEDULED','CHECKED_IN')` (atomic slot claim).

## ERD

```mermaid
erDiagram
    BRANCH ||--o{ STAFF_ASSIGNMENT : "scopes"
    USER ||--o{ STAFF_ASSIGNMENT : "works at"
    DOCTOR ||--o{ DOCTOR_BRANCH : "works at"
    BRANCH ||--o{ DOCTOR_BRANCH : "hosts"
    DOCTOR_BRANCH ||--o{ DOCTOR_SCHEDULE : "has"
    DOCTOR ||--o{ APPOINTMENT : "sees"
    PATIENT ||--o{ APPOINTMENT : "books"
    APPOINTMENT |o--o| VISIT : "leads to"
    VISIT ||--o{ DIAGNOSIS : "has"
    VISIT ||--o{ LAB_ORDER : "orders"
    LAB_TEST ||--o{ LAB_ORDER : "is"
    LAB_ORDER ||--o| LAB_RESULT : "yields"
    VISIT ||--o{ PRESCRIPTION : "has"
    PRESCRIPTION ||--o{ PRESCRIPTION_LINE : "lists"
    PATIENT ||--o{ INVOICE : "owes"
    INVOICE ||--o{ INVOICE_ITEM : "has"
    INVOICE ||--o{ PAYMENT : "settled by"
    PATIENT ||--o| CHAT_THREAD : "owns"
    CHAT_THREAD ||--o{ CHAT_MESSAGE : "has"
    CHAT_MESSAGE ||--o{ CHAT_FILE : "attaches"
    PATIENT ||--o{ NOTIFICATION : "receives"
    USER ||--o{ AUDIT_LOG : "performs"
    PATIENT ||--o{ AUDIT_LOG : "subject of"
```

> Note: patients are **global** (no `branch_id`). Appointments, visits, invoices, schedules,
> and staff assignments are branch-scoped. Doctors may appear in multiple `DOCTOR_BRANCH`.

## Tables (key columns)

### Identity & tenancy

- **branch** — id, name, address, phone, `tax_rate numeric(5,2) default 0`, active.
- **user** — id, full_name, email?, phone (unique), password_hash? (staff), role enum, totp_secret?, active, is_patient_account bool. _(One table for staff + patient identities; patients have password NULL.)_
- **staff_assignment** — user_id, branch_id, PK(user,branch).
- **doctor** — user_id (1:1), specialty, slot_minutes (15|30), avatar_url?.
- **doctor_branch** — doctor_id, branch_id, `consultation_fee numeric(10,2)`, PK(doctor,branch).
- **doctor_schedule** — id, doctor_branch_id, weekday (0-6), start_time, end_time, breaks jsonb.
- **refresh_token** — id, user_id, token_hash, expires_at, revoked_at, replaced_by?.
- **otp_code** — phone, code_hash, purpose (login), expires_at, attempts, consumed_at.

### Patients

- **patient** — id, user_id? (link to portal identity, 1:1 when exists), full_name_ar, full_name_en?, dob, gender, mobile (unique), national_id?, address?, blood_type?, allergies text, notes, active, `deactivated_at?`.

### Scheduling

- **appointment** — id, branch_id, patient_id, doctor_id, slot_start timestamptz, slot_minutes, status enum(scheduled,checked_in,completed,cancelled,no_show), source enum(reception,patient,walk_in), cancel_reason?, cancel_by?.
  - Unique partial index: `(doctor_id, slot_start) WHERE status IN ('scheduled','checked_in')` → **atomic slot claim** (DB-enforced, no double-book).

### Clinical

- **visit** — id, branch_id, appointment_id?, patient_id, doctor_id, status enum(in_progress,completed), started_at, completed_at?, vitals jsonb.
- **diagnosis** — id, visit_id, text, icd10_code?, is_primary bool.
- **lab_test** — id, name_ar, name_en, price numeric(10,2), result_type enum(numeric,text), unit?, active.
- **lab_order** — id, visit_id, branch_id, lab_test_id, status enum(ordered,result_ready,external), ordered_by.
- **lab_result** — id, lab_order_id, value_numeric?, value_text?, entered_by, entered_at, source enum(internal,external_pdf).
- **prescription** — id, visit_id, doctor_id, notes, issued_at.
- **prescription_line** — id, prescription_id, medication, dose, route, frequency, duration, notes.
- **clinical_note** — id, patient_id, visit_id?, author_id, type enum(note,correction), body, created_at. _(Correction notes reference the locked visit.)_

### Billing

- **invoice** — id, branch_id, patient_id, visit_id?, status enum(open,partially_paid,paid,void), currency default 'EGP', tax_rate snapshot, subtotal, discount, total, void_reason?, void_by?, issued_at?.
- **invoice_item** — id, invoice_id, description, qty, unit_price, discount, item_type enum(consultation,lab,other).
- **payment** — id, invoice_id, amount (≥0 for pay, <0 for refund), method enum(cash,card,fawry_code,other), recorded_by, reference?, created_at.

### Chat

- **chat_thread** — id, patient_id, branch_id?, created_at. _(One per patient.)_
- **chat_message** — id, thread_id, sender_type enum(patient,staff), sender_id, body, created_at.
- **chat_file** — id, message_id, storage_key, content_type, bytes, uploaded_by.

### System

- **notification** — id, user_id, channel enum(in_app,sms), type, payload jsonb, status enum(pending,sent,failed), attempts, last_error?.
- **job** — id, type, payload jsonb, status enum(queued,running,done,failed), attempts, locked_by?, run_after, last_error?.
- **audit_log** — id, actor_id, actor_role, action, entity_type, entity_id, branch_id?, ip, before jsonb?, after jsonb?, created_at. _(No updated_at — immutable.)_

## Indexing & integrity highlights

- Unique partial index on `appointment` (slot claim) — the concurrency guarantee.
- `patient.mobile` unique; `user.phone` unique (staff + patient shared pool).
- `audit_log` append-only: a separate DB role for the app that has INSERT only on this table; no UPDATE/DELETE granted.
- `visit` completed → `completed_at NOT NULL` + app guard; DB trigger (optional) can block UPDATE of clinical columns after completion.
- Money as `numeric(12,2)`. Times stored timestamptz (clinic TZ = Africa/Cairo, rendered per locale).
