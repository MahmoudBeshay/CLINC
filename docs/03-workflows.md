# User Workflows

Actor abbreviations: **SA** Super Admin · **BA** Branch Admin · **DOC** Doctor · **REC** Receptionist · **PAT** Patient

## W1 — Clinic & staff setup (one-time, then occasional)

1. SA creates branches (A, B).
2. SA/BA create staff users (email/phone + temp password → forced change on first login; TOTP offered for admins).
3. BA creates doctor profile: specialty, slot duration, per-branch consultation fee.
4. BA sets each doctor's recurring weekly schedule per branch.
5. BA seeds lab catalog (name, price, result type).

## W2 — Patient registration (REC, at desk or by phone)

1. REC searches by phone/name → duplicate warning if hit.
2. Creates patient (name, DOB, gender, unique mobile).
3. Optional: national ID, address, blood type, allergies.
4. Patient is immediately bookable. (Portal account is created lazily on first OTP login.)

## W3 — Booking (REC or PAT)

**Receptionist (phone walk-in):**

1. REC opens doctor's calendar for the day/week → sees free slots.
2. Creates appointment → patient gets confirmation (in-app + SMS).
3. Walk-in with no slot: REC books the next open slot or checks in directly (walk-in flag).

**Patient (portal, from phone):**

1. PAT logs in with phone + SMS OTP.
2. PAT picks branch → doctor → date (≤30 days) → available slot (live availability API).
3. Books atomically → confirmation in-app + SMS.
4. Self-cancel: free if ≥24h before; <24h the system blocks (front desk decides by phone).

## W4 — Visit (the core clinical loop)

1. **Check-in (REC, morning):** patient checked in at scheduled time (or walk-in) → appointment `checked_in` → visit record opened (`in_progress`).
2. **Doctor opens visit:** full patient 360 loads — history, prior visits, prescriptions, lab results, allergies, vitals trend.
3. Doctor records vitals (optional), chief complaint, notes, primary + secondary diagnosis (ICD-10 optional).
4. Doctor **orders labs** from catalog → appears on the visit and in the lab work queue.
5. Doctor writes **e-prescription** → printable AR/EN PDF.
6. Doctor **completes visit** → appointment `completed` → record **locks** (corrections only via attributed correction notes) → invoice auto-draft created (consultation + ordered labs).
7. **Lab result (BA/REC, later):** staff enter result → `result_ready` → PAT notified (in-app + SMS).
8. No-show: REC marks appointment `no_show` (end of day or on-the-spot).

## W5 — Billing (REC, after visit)

1. Invoice draft exists (auto) or REC creates manual invoice (walk-in labs, "other" items).
2. REC reviews line items, applies discounts if any → issues invoice.
3. PAT pays at counter → REC records payment (cash / card / fawry_code / other) → state `paid` (or `partially_paid`).
4. REC prints AR/EN PDF receipt.
5. Exception: void (BA/SA, reason recorded) or refund (SA/BA, negative payment line).
6. PAT sees invoice status + amounts in portal at all times.

## W6 — Patient messaging (PAT ↔ clinic)

1. PAT opens chat (one thread, per patient) → message delivered real-time to clinic inbox.
2. Auto-reply: clinical questions are steered to the front desk (no doctor replies in MVP).
3. REC/BA opens inbox, reads, replies "as the clinic"; can attach documents (e.g. scanned prescription).
4. PAT can attach documents (e.g. external lab report) — stored to R2, presigned access, linked to patient record.
5. New message → in-app notification to staff with inbox permission (+ SMS ping).
6. Chat is PHI: retained with the record, access logged.

## W7 — Reporting (BA/SA)

1. BA opens branch reports: daily revenue, revenue by doctor, unpaid invoices, lab revenue.
2. SA opens cross-branch rollup.
3. Export any report to CSV.

## W8 — Privacy request (REC, at request of PAT or lawyer)

1. REC/BA deactivates patient record → hidden from search, data preserved.
2. Patient export (JSON/PDF of their own data) available to admin on request.
3. Event recorded in audit log.
