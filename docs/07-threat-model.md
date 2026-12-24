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

## ASVS Level 1 Checklist

Release gate: OWASP ASVS 4.0.3 **Level 1** self-assessment, re-run each phase (doc-07 rule).
**Status: re-run 2026-12-24 (Phase 2.5 gate).** All L1 requirements in scope for the current build
(code + CI; no VPS/deploy yet) are covered by the Phase 2.5 automated gates or Phase 0–2 tests.
Open items are listed below and carried forward — never deleted.

| ASVS 4.0.3 area                | Evidence (repo)                                                                                                                                                          | Status             |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| V02 Architecture               | ADR-0001…0012; single-process monolith (ADR-0009); no new trust boundaries in Phase 2.5                                                                                  | Covered            |
| V03 Authentication             | Argon2id, refresh rotation + reuse detection, TOTP admins, OTP rate limits; auth API tests (Phase 0–1)                                                                   | Covered            |
| V04 Cryptographic services     | Argon2id high params; crypto-dep CVEs gated by SCA; TLS 1.2+ at edge (Caddy) — unverified until deploy                                                                    | Open until deploy  |
| V05 Session management         | 15-min access / 7-d hashed refresh; reuse → family revoke (Phase 0)                                                                                                      | Covered            |
| V06 Access control             | RBAC guards + programmatic role×endpoint sweep; branch scoping at the data layer; patient self-scope; cross-branch tests (Phase 0–2); committed-secret scan (Phase 2.5)  | Covered            |
| V07 Validation & output encoding | zod/class-validator at boundaries; Next.js output encoding; SAST + DAST active testing (Phase 2.5)                                                                       | Covered            |
| V08 Error handling & logging   | typed domain errors → mapped HTTP; pino + PHI redaction; PHI-in-logs test (Phase 0–2)                                                                                    | Covered            |
| V09 Data protection            | no PHI in logs/URLs (test-enforced); Trivy secret scan on every PR (Phase 2.5); encrypted backups designed (doc 09) — not deployed                                      | Partially covered  |
| V10 Business logic             | slot-claim race (AC3), lock-after-complete (AC4); billing state machine lands Phase 3                                                                                     | Covered            |
| V13 Business functionality     | `npm ci` locked installs; SCA (npm audit + `.sca-baseline`) + Semgrep on every PR; Trivy image scan on main (Phase 2.5)                                                  | Covered            |
| V14 Configuration              | compose + Caddyfile in-repo; lint `--max-warnings 0`; dev-only flags gated (`DEV_OTP`); prod/staging config unverified until deploy                                     | Partially covered  |
| V17/V18 Logging, monitoring, resilience | E2E 3 core loops + k6 load smoke (p95 < 300 ms) on main (Phase 2.5); pino JSON, `/health`, `/metrics`, Sentry configured; alerts live at deploy              | Partially covered  |

Phase 2.5 gates → coverage: SAST (Semgrep, every PR) → V05/V07 classes · DAST (ZAP, main, active
testing) → V05 auth/session/input validation · SCA (npm audit, every PR) → V13 supply chain / V04
crypto deps · Trivy fs secret scan (every PR) → V06 credential exposure · Trivy image scan (main) →
V13 runtime images · E2E + k6 (main) → V14 / availability · lint → code-quality baseline · RBAC
sweep + PHI-in-logs tests (Phase 2) → V06 / V09 (already present).

**Open items (carried forward, never deleted):**

1. Law 151/2020 posture (T16): retention period, residency, formal assessment — lawyer/accountant; go-live.
2. TLS 1.2+ / HSTS at the edge: Caddy config in-repo, unverified until staging deploy (V04).
3. Prod/staging config + monitoring/alerting live (V14/V17): needs the VPS; doc 09 design only.
4. Backups + monthly restore drill (acceptance #8, V18): designed (doc 09), not implemented — no VPS/object storage yet.
5. Supply-chain baseline hygiene: `.sca-baseline` (11) + `.trivyignore` (10) entries reference `#tbd` until
   tracker issues are filed; baselines must shrink as fixes land (V13).
6. ~~`main` `verify` job first real run~~ **RESOLVED (2026-12-24)**: ran on main. First two runs failed at
   DAST — case-sensitive `loaddir` folder matching (fixed PR #5) and the report write needing uid-1000
   write access to the mounted dir (fixed PR #6); both documented in `infra/zap/README.md`.
   Run 51533560606 (`main` @ `6bd2990`) GREEN: DAST 3 findings all baselined, k6 p(95)=12.71 ms.
7. SMS gateway + object storage: dev `none` provider / no local MinIO; T12/T13 mitigations partial until Phase 3.

## Out of scope (MVP)

- Pen test, ASVS L2, formal compliance attestation, ISO 27001 — all **go-live / post-MVP** items.
