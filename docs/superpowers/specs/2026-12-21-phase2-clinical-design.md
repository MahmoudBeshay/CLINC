# Phase 2 Design — Clinical (backend + staff UI)

Date: 2026-12-21 · Status: APPROVED (user 2026-12-21, incl. walk-in ruling) · Authority: docs/01–06, ADR-0010, roadmap Phase 2

## Intent

Staff can run a full visit day in the browser: check in a patient, open a visit with the
patient's full history, record vitals/notes/diagnosis, order labs, write a prescription,
complete and lock the record — and enter lab results that notify the patient.

Roadmap gate (must be demonstrable): *full visit → completed, locked record, PDF
prescription, lab result the patient is SMS'd about.*

## Scope

**In (backend):**
1. Clinical schema: `visit`, `diagnosis`, `lab_test`, `lab_order`, `lab_result`,
   `prescription`, `prescription_line`, `clinical_note` (docs/05-data-model.md §Clinical).
2. Visit lifecycle: check-in (appointment → `checked_in`) opens a visit (`in_progress`);
   **walk-in** = open visit with `appointment_id` null (patient + doctor picked at desk —
   the deferred Phase-1 walk-in flow lands here per roadmap).
3. Visit content while `in_progress`: vitals (jsonb: temp, bp sys/dia, heart rate, weight,
   height, spo2 — all optional), clinical notes, diagnoses (text + optional free-text
   `icd10_code`, one flagged primary).
4. **Complete → lock (ADR-0010):** completing sets `completed_at`, flips the appointment to
   `completed`, and makes the visit immutable — further vitals/note/diagnosis/lab/rx
   mutations are rejected with a typed error; corrections are new `clinical_note`
   rows with `type: 'correction'` (doctor or SA, attributed). No hard deletes anywhere.
5. Labs: catalog CRUD (SA/BA) + seed tests; doctor orders from catalog inside a visit;
   lab work queue (per branch, ordered + result_ready states); result entry (BA/REC/DOC)
   → `result_ready` → patient notified (in-app + SMS via the existing notification fan-out).
6. Prescriptions: one per visit, editable line items (medication, dose, route, frequency,
   duration, notes) while `in_progress`; printed after completion.
7. **Patient 360 timeline:** `GET /patients/{id}/timeline` — visits (with vitals,
   diagnoses, notes), lab orders/results, prescriptions, cross-branch (patients are
   global), access **audited**.
8. RBAC exactly per docs/02 matrix: visits create/complete = SA + doctor (own visits);
   BA views clinical but does **not** create visits; lab results = SA/BA/REC/DOC;
   lab catalog = SA/BA. Programmatic RBAC sweep extended to the new endpoints.
   **Ruling (builder check 2026-12-21):** "create visit" in the matrix means *clinical
   authoring* — vitals/notes/diagnosis/rx are DOC/SA-only even on a visit a REC opened.
   REC/BA cause visits to exist only via check-in (W4) or walk-in-at-desk (W3); the
   walk-in endpoint is a desk action (empty visit), so REC/BA may call it. This resolves
   the docs/02-vs-W3 tension; flagged for user approval with the design.
9. Audit: every visit/timeline/lab-result access and every clinical create/update writes
   an `audit_log` row (append-only role already in place).

**In (staff UI — the "b" scope):**
10. **Design shell**: RTL-first layout, AR/EN via the existing i18n lib, color/typography
    tokens, shared components (Card, Button, Input, Table, Badge, Modal-free dialogs).
    CSS Modules only — no UI framework, no new CSS dependency. Applied to all existing
    pages (landings, both logins, patient portal, staff dashboard).
11. **Appointments dashboard** (staff home): today's list (patient, phone, doctor, slot,
    status) + actions check-in / no-show / cancel with the 24h rule surfaced for
    patient-booked appointments. Check-in opens the visit → links to the visit screen.
    Doctors get "my appointments".
12. **Visit screen**: patient 360 sidebar (allergies, vitals trend, past visits, lab
    results, prescriptions) + vitals form + notes + diagnoses (primary flag) + order labs
    (search catalog) + prescription editor + **Complete** action with confirmation.
    Completed visits render read-only with the correction-note affordance.
13. **Labs screens**: work queue + result entry; catalog management (BA/SA).
14. **Prescription print view**: dedicated route (AR or EN), print CSS → user prints to
    PDF (`window.print()`).

**Out (deferred, with where they go):**
- **Invoice auto-draft on visit completion** → Phase 3 (billing module doesn't exist yet;
  roadmap scopes auto-drafts to Phase 3). W4 step 6 is the ideal flow; until Phase 3,
  completing a visit simply locks it.
- Patient-side result/prescription views → Phase 3 (patient portal polish chunk).
- ICD-10 searchable database → none (free-text optional code; a full ICD-10 dataset is
  post-MVP).
- Walk-in appointment auto-booking → walk-in opens a visit directly (no synthetic
  appointment row).
- Playwright E2E for the visit loop → API/integration tests carry the gate; UI verified
  manually in the compose stack (E2E setup itself remains a CI/main-phase item).
- DB trigger for lock enforcement → app-level guard (data model marks the trigger
  optional); the audit trail + tests cover it.

## Approaches considered

- **(a) Backend only** (roadmap as written): cheapest, but the staff white-screen problem
  persists — rejected by decision 2026-12-21 (user: "b").
- **(b) Backend + staff clinical UI** (chosen): one design shell reused across all
  screens; every screen maps to an endpoint in §In above, so UI tasks come after their
  API task and are testable against real endpoints.
- **(c) (b) + patient-side screens**: rejected for this phase — keeps Phase 2 = "staff
  runs a visit day"; patient portal screens ride with Phase 3.

## Key decisions (rulings for the plan)

| # | Decision | Why | Cost if wrong |
|---|----------|-----|---------------|
| 1 | Prescription PDF = print view (print CSS + `window.print()`), AR/EN toggle | No PDF lib, Arabic shaping is a known pain in JS PDF generators; the artifact (PDF) is still what W4 asks for | If a true generated PDF is required at go-live, add `@react-pdf/renderer` then — endpoint already returns rx JSON |
| 2 | Vitals as one jsonb column, no per-vital tables | Data model says `vitals jsonb`; trend view is the only consumer | If per-vital analytics become a requirement (Phase 4), backfill from jsonb |
| 3 | Lock = app-level service guard on `status === 'completed'` | Data model marks the DB trigger optional; one guard in the visit service covers all clinical mutations | A future module bypassing the service could mutate a locked visit — sweep test asserts via endpoints |
| 4 | ICD-10 = optional free-text code + text | No ICD-10 dataset in scope | Reporting by diagnosis is limited to free text |
| 5 | Walk-in = visit with null appointment | `appointment_id?` already optional; no synthetic data | Day-list joins must tolerate null appointment (test) |
| 6 | CSS Modules + logical properties (RTL-first), no Tailwind/UI kit | AGENTS: no unnecessary dependencies; 4 pages today, ~9 total | More hand-rolled styling than a kit would give |
| 7 | Design shell is its own plan task BEFORE screens | Every screen inherits tokens/components; avoids 9 restyles | One extra task before any visible screen |

## API additions (docs/06 to be extended in this phase)

| Method | Path | Access |
| --- | --- | --- |
| POST | /appointments/{id}/check-in | REC/BA (B) — opens visit |
| POST | /visits (walk-in: {patient_id, doctor_id, branch_id}) | REC/BA/DOC/SA (B) — desk action, opens an EMPTY visit; clinical content stays DOC/SA (see ruling below) |
| GET | /visits/{id} | DOC (own) / BA (B) / SA — read-only, audited |
| PATCH | /visits/{id} (vitals, while in_progress) | DOC (own) / SA |
| POST | /visits/{id}/notes | DOC (own) / SA |
| POST | /visits/{id}/diagnoses · DELETE /visits/{id}/diagnoses/{did} | DOC (own) / SA (in_progress only) |
| POST | /visits/{id}/complete | DOC (own) / SA |
| POST | /visits/{id}/corrections (clinical_note type=correction) | DOC / SA |
| GET | /labs/queue?branch= | REC/BA/DOC (B) |
| POST | /labs/orders (in visit) | DOC |
| POST | /labs/orders/{id}/result | REC/BA/DOC (B) — notifies patient |
| GET/POST/PATCH | /lab-tests | SA/BA (catalog) |
| GET/POST | /visits/{id}/prescription · /prescription/lines | GET: DOC (own) / BA (B) / SA. POST (write): DOC (own) only — matrix "Write prescriptions" SA = — |
| GET | /patients/{id}/timeline | DOC (B-read) / BA (B) / SA — audited (REC excluded — "admin view" in docs/02 = the existing patient admin view REC already has) |

Error codes added: `visit_completed` (409, locked), `lab_not_ordered` (404),
`prescription_locked` (409).

The prescription **print view is a web route**, not an API endpoint (decision 1): the staff
app renders the rx JSON from `GET /visits/{id}/prescription` (which carries the RBAC guard)
through the shared AR/EN dictionaries into a print-CSS page → `window.print()`.

## Testing (docs/08 patterns)

- **Unit:** visit state machine (open→complete→locked; correction allowed, edit denied),
  vitals validation, prescription line validation.
- **API/integration (testcontainer):** full visit loop (check-in → content → labs → rx →
  complete → all mutations 409 → correction note 201); walk-in visit (null appointment);
  doctor-own-visit RBAC (doctor A cannot open/complete doctor B's visit; BA cannot create
  visits); lab result → notification row (sms channel) for the patient; timeline
  cross-branch read + audit row; RBAC sweep extended.
- **UI:** manual walkthrough in the compose stack (both languages, RTL) as the phase
  gate; screenshots optional.
- PHI: vitals/notes are clinical content — never in logs (existing pino redaction),
  no PHI in UI test fixtures beyond the seeded dev patient.

## Definition of done

- Roadmap Phase 2 gate demonstrable live: full visit on the dev patient → completed +
  locked (rejection shown) → AR and EN prescription printed → lab result entered →
  patient notification row (SMS channel, `none` provider).
- 100% of new endpoints in the RBAC sweep; suite green + typecheck clean;
  docs/06 + 10-roadmap (UI scope lines per phase) + 05 (column naming, if drifted)
  updated; Obsidian notes appended; graph updated.
