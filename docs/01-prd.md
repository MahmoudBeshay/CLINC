# Clinic Management System — Product Requirements Document

Status: **Draft for approval** · Version 0.1 · Jurisdiction: **Egypt** · Scope: 1 clinic, 2 branches

## 1. Vision

A web-based clinic management platform for a 2-branch Egyptian clinic covering the full daily
operational loop: patient registration → appointment → visit → clinical record → labs →
prescription → billing — with a patient-facing portal for booking, results, reminders, and
messaging with the clinic.

This project is built to **production-grade standards** (real auth, RBAC, audit, tests, CI/CD,
Docker) with demo data until go-live. Formal regulatory work (retention ruling, pen test, data
residency hosting) is scheduled for the go-live milestone, not the MVP.

## 2. Users

| User         | Who                                   | Primary value                                              |
| ------------ | ------------------------------------- | ---------------------------------------------------------- |
| Super Admin  | Clinic owner                          | Full control, both branches, pricing, reports              |
| Branch Admin | Per-branch manager                    | Staff/schedules, invoices, lab catalog, branch reports     |
| Doctor       | 1+ per branch                         | Fast visit workflow, full patient history, e-prescription  |
| Receptionist | Front desk, per branch                | Registration, booking, check-in, invoices, payments        |
| Patient      | Portal user (phone number = identity) | Book from phone, get reminded, see results, message clinic |

## 3. MVP scope (functional requirements)

### F1 — Patients

- Registration: name (AR preferred), DOB, gender, **unique mobile number (login id)** required; national ID, address, blood type, allergies optional.
- **Patients are global** (one record per human across branches); operational data is branch-scoped.
- Search, duplicate warnings (exact phone / same name+DOB). No merge feature in MVP.
- Deactivation (privacy request) hides from search, preserves data.

### F2 — Staff, doctors, scheduling

- Staff users with one role each; assigned to 1+ branches.
- Doctor profile: specialty, slot duration (15/30 min), consultation fee **per branch**.
- Recurring weekly schedule per doctor per branch (weekday + start/end + breaks).
- Slots generated from schedule; atomic claim on booking (no double-book).

### F3 — Appointments

- One appointment = patient + doctor + branch + slot.
- States: `scheduled → checked_in → completed | cancelled | no_show`.
- Booking by receptionist or patient portal (30-day window, any branch/doctor with that branch in schedule).
- Patient self-cancel free up to 24h before; inside 24h blocked for self (staff can always cancel).
- Walk-in: receptionist books open slot or checks in directly.

### F4 — Visits & clinical records

- Visit created at check-in; closed by doctor. Vitals (optional quick fields).
- Free-text chief complaint/notes; diagnosis primary+secondary (free text, optional ICD-10).
- Orders (labs) and prescriptions created inside the visit, linked to it.
- **Lock after complete**: no edits; corrections via timestamped, attributed correction notes.
- Clinical data append-only in spirit: no hard delete for any role; full audit trail.
- Patient 360: timeline of visits, prescriptions, lab results — visible across branches.

### F5 — Prescriptions

- e-Prescription: medication (free text + autocomplete), dose, route, frequency, duration, notes.
- Printable PDF, Arabic + English. No interaction checking, no insurance e-submission.

### F6 — Laboratory

- Lab test catalog (name, price, result type).
- Doctor orders tests in visit → staff enter result (numeric or text) → patient notified (in-app + SMS).
- External reports: patient uploads PDF (portal/chat); stored with record.
- No LIS/HL7/equipment integration in MVP.

### F7 — Billing

- Consultation fee per doctor (per branch) + lab catalog prices + free-text "other" items.
- Invoice auto-drafted on visit completion; manual invoices allowed (walk-in labs, extras).
- Line items: description, qty, unit price, optional discount. Currency EGP. Tax-rate setting per branch (default 0).
- States: `open → partially_paid → paid | void`. Partial payments. Methods: cash, card, fawry_code, other.
- Void never delete (void keeps who/when/why). Refund = negative payment line, admin only.
- Printable PDF receipt, AR/EN. Patients see invoice status in portal.

### F8 — Reports

- Branch-scoped: daily revenue, revenue by doctor, unpaid invoices, lab revenue. CSV export on all.

### F9 — Patient portal

- Auth: **phone + SMS OTP** (no password).
- Profile, upcoming appointments, history (visits summary, diagnosis, prescriptions, lab results, invoices).
- Book/cancel appointments (rules above).
- Receive reminders and result notifications (in-app).
- **Chat**: one shared clinic inbox per clinic; one thread per patient; any staff with inbox permission replies "as the clinic"; doctors not involved in MVP; auto-reply steering clinical questions to front desk.
- Document upload (images/PDF) patient→clinic; staff can attach documents back (e.g. scanned prescription).

### F10 — Notifications

- In-app (both portals) + SMS via one gateway: booking confirm, 24h reminder, staff cancellation, lab result ready, new chat message (staff).
- SMS best-effort: failures stay pending in DB and retry; app never fails because of SMS.
- Rate limits: OTP max 5/min/phone, 15/hour.

### F11 — Administration

- Branches, staff users, roles, schedules, lab catalog, pricing, tax settings.
- Audit log viewer (admin): logins, clinical CRUD, record access, invoice voids, role changes.

## 4. Explicit non-goals (MVP)

- Online payments / payment gateway (Phase 4; gateway decision deferred).
- Patient↔doctor direct chat (Phase 4).
- Insurance billing (not now; `billing_type` flag kept in mind).
- Cross-branch comparison analytics; recurring bookings; waitlists; templates ("copy last visit").
- LIS/HL7, drug interaction checking, SNOMED mapping, structured problem list.
- Multi-clinic (tenant) support; K8s; Terraform; Redis broker; GraphQL; mobile native apps.

## 5. Non-functional requirements

| Area            | Requirement                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Performance     | Core pages < 2s on a 3-yr phone; availability API p95 < 300ms; sized for ≤50 staff, ≤100k patients, ≤500 visits/day per branch |
| Availability    | Business hours critical; target 99.5% monthly; single-VPS deployment (see ADR-0009)                                            |
| Resilience      | RPO ≈ 24h, RTO ≈ hours; daily encrypted backups off-box; restore tested monthly by script                                      |
| Security        | See `docs/07-threat-model.md`; OWASP ASVS L1 as release gate                                                                   |
| Privacy         | PHI minimized in logs/URLs; presigned short-lived file URLs; audit incl. staff record-access                                   |
| Localization    | Arabic (RTL) + English, both first-class; AR/EN PDF output                                                                     |
| Compliance      | Egypt Law 151/2020 design posture; retention period = open item (lawyer); VAT = open item (accountant)                         |
| Auditability    | Append-only audit log, not writable by any app DB role                                                                         |
| Maintainability | TS strict across monorepo; OpenAPI contract; 100% of endpoints covered by API tests                                            |

## 6. Risks & dependencies

| Risk / dependency                                         | Mitigation                                                                          |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| SMS gateway cost/reliability (OTP + reminders share it)   | One provider, best-effort delivery, pending-retry queue; provider chosen at Phase 1 |
| Real-data go-live residency (no AWS/Hetzner Egypt region) | Regional/Egypt host at go-live; no code impact                                      |
| VAT applicability unknown                                 | Per-branch tax-rate setting, default 0; accountant ruling                           |
| Medical record retention unknown                          | Indefinite retention + deactivation; lawyer ruling                                  |
| Chat creates operational obligation (someone must answer) | Shared inbox + auto-reply; staff policy is a go-live checklist item                 |
| Slot contention under load                                | Atomic claim (advisory lock / unique constraint) + concurrency test                 |

## 7. MVP acceptance criteria

See `docs/10-roadmap.md` §4 (10 testable criteria).
