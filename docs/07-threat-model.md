# Security Threat Model

Asset (crown jewel): **patient PHI** — clinical records, chat, lab results, contact data, plus
**money** (invoices/payments) and **availability** (booking).

Method: STRIDE over the main flows. Controls map to ADRs and the PRD NFRs. Release gate: OWASP
ASVS **Level 1** self-assessment checklist, re-run each phase; pen test + ASVS L2 before real-data
go-live.

## Threats & mitigations

| #   | Threat (STRIDE)                       | Scenario                                            | Mitigation                                                                                                                                                          | Residual |
| --- | ------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| T1  | **Tampering**                         | Insider/bug edits a completed visit                 | Lock-after-complete (app + DB trigger); corrections only via attributed `clinical_note`; audit row on every write (ADR-0010)                                        | Low      |
| T2  | **Tampering**                         | Actor deletes records to hide error                 | Append-only clinical tables; `audit_log` INSERT-only DB role; invoices void-never-delete                                                                            | Low      |
| T3  | **Repudiation**                       | "I didn't open that record / void that invoice"     | `audit_log` records actor, role, ip, before/after; staff record-**access** is logged (PRD)                                                                          | Low      |
| T4  | **Information disclosure**            | Exfil PHI via API                                   | RBAC + branch scoping in **data layer** (not UI); patient endpoints self-scoped; presigned URLs short-lived; PHI redacted from logs (test-enforced); no PHI in URLs | Low      |
| T5  | Information disclosure                | Log/error leak (stack traces, SQL)                  | Structured logs with redaction middleware; sanitized errors in prod; Sentry scrubber                                                                                | Low      |
| T6  | **Elevation of privilege**            | Patient token reaches staff endpoint                | Token carries `type` claim; guards reject mismatched type; separate guard chains per portal                                                                         | Low      |
| T7  | Elevation                             | Branch A admin reads branch B                       | `branch_id` injected server-side; API test asserting cross-branch 404/403 (acceptance #1)                                                                           | Low      |
| T8  | **Brute force**                       | OTP guessing (6 digits)                             | Rate limit 5/min/phone, 15/hour; code expires 5 min; attempts counted; alert on threshold                                                                           | Low      |
| T9  | **Brute force / credential stuffing** | Staff password spray                                | Argon2id (high params), per-IP + per-account lockout, TOTP for admins, unique phones/emails                                                                         | Low      |
| T10 | **Session hijack**                    | Stolen refresh token (long-lived)                   | Refresh stored hashed; rotation with reuse detection (reuse → revoke family); 7d max; logout revokes                                                                | Med      |
| T11 | **DoS**                               | Slot-claim race / booking flood                     | Atomic DB slot claim (unique partial index); idempotency keys; Caddy + app rate limits                                                                              | Low      |
| T12 | DoS                                   | SMS gateway abused (cost attack)                    | OTP rate limits (T8); per-phone daily cap; gateway spend alert                                                                                                      | Low      |
| T13 | **Malicious file**                    | Chat upload with malware / path traversal           | Store in R2 (never executed); content-type allowlist; size cap; presigned private URLs; filename sanitized; scan hook for later                                     | Low      |
| T14 | **Supply chain**                      | Compromised npm dep                                 | `npm ci` locked installs; `audit` in CI; minimal deps; Dependabot                                                                                                   | Med      |
| T15 | **Infrastructure**                    | VPS lost / disk fails / ransomware                  | Daily encrypted `pg_dump` + weekly basebackup to R2 (different provider); restore drill monthly (acceptance #8); RPO~24h stated honestly                            | Med      |
| T16 | **Privacy/legal**                     | Law 151/2020 breach (retention, consent, residency) | Open items flagged (lawyer/accountant); no intl data transfer in MVP; patient export + deactivation; audit of access                                                | **Open** |
| T17 | Chat = PHI                            | Unattended inbox, clinical advice in chat           | Auto-reply steers clinical Qs; chat stored/audited as PHI; staff policy = go-live checklist                                                                         | Med      |

## Data protection (Law 151/2020 posture)

- **Encryption in transit**: TLS 1.2+ everywhere (Caddy/HSTS). **At rest**: encrypted disk (DB), R2 default encryption, backups encrypted (age) before upload.
- **Minimization**: only required fields; national ID optional.
- **Access control**: least-privilege roles (doc 02); record-access logged.
- **Retention**: indefinite for clinical (open item — lawyer); deactivation = hidden-but-present.
- **Rights**: patient export (JSON/PDF) of own data; deactivation on request.
- **Transfer**: single VPS + chosen-region storage bucket; no MVP international transfer.
- **Incident response**: runbook page (detect via Sentry/uptime → contain by revoke/rotate → assess → notify per law if required). Owner: SA.

## Secrets

- `.env` (git-ignored) locally; GitHub Actions secrets in CI/CD; no secrets in images; rotation runbook (DB, JWT, refresh, R2 keys, SMS key).

## Out of scope (MVP)

- Pen test, ASVS L2, formal compliance attestation, ISO 27001 — all **go-live / post-MVP** items.
