# ZAP DAST Gate (Phase 2.5, Task 8)

OWASP ZAP baseline DAST of the dev stack, run through `scripts/security-gates.mjs dast`
(`npm run scan:dast`) so local (Windows) and CI (ubuntu) execute identical Docker commands
(docs/09-devops.md, "Security scanning"). ZAP runs **in Docker only** — no local install.

## Image

`ghcr.io/zaproxy/zaproxy:latest` (ZAP 2.17.x). docs 09 lists `zaproxy/zaproxy`, but that
repository does not exist on Docker Hub (pull denied — verified 2026-12-23); the official
image is published on ghcr.io. docs 09 should be updated to match (same class of deviation
as the k6 note in `scripts/security-gates.mjs`).

## Scope

| Target | Default                                     | What runs                                                                                                                                                                                       | Auth                                                       |
| ------ | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| API    | `http://localhost:3001` (`DAST_TARGET`)     | OpenAPI-driven: spec at `GET /api/v1/openapi.json` (ADR-0004 artifact) drives URL discovery → active scan under ZAP's built-in `API-Minimal` policy (high-confidence, low-noise) + passive scan | staff bearer (one plan) and patient bearer (a second plan) |
| Web    | `http://localhost:3000` (`DAST_WEB_TARGET`) | anonymous spider of public/login surfaces (≤3 min, depth 4) + passive scan                                                                                                                      | none                                                       |

Container networking: the ZAP container reaches the host stack via `host.docker.internal`
(`--add-host host.docker.internal:host-gateway`). A target is rewritten to
`host.docker.internal` **only when its host is exactly `localhost`** — the same rule as the
`load` gate — so the same command works on Windows (Docker Desktop) and on CI (ubuntu).

## Users (synthetic dev-seed identities — never real PHI)

- **staff** — receptionist `+201001000004` / `Dev-Only-Password-123!` (dev seed; non-admin,
  no TOTP) → `POST /api/v1/auth/staff/login` → `accessToken`.
- **patient** — `+201002000001` → `POST /api/v1/auth/patient/otp/request` then
  `POST /api/v1/auth/patient/otp/verify` (dev OTP `123456`) → `data.access`.

Tokens are single-use and **freshly minted immediately before the scan** (15-min access TTL
vs the ≤20 min scan budget). Token values are written only into the rendered (git-ignored)
HttpSender scripts under `e2e/reports/zap/` and are never logged or committed. These are
synthetic dev-seed fixture identifiers, documented here per docs 09 ("No PHI in scanner
configs, baselines, or reports").

## How the scan works

ZAP Automation Framework plans. Templates live in `infra/zap/`; each run renders them into
the git-ignored `e2e/reports/zap/`:

1. `plan-api-staff.yml` / `plan-api-patient.yml` (from `plan-api.template.yml`):
   a `script` job loads the rendered Graal.js HttpSender script
   (`scripts-<user>/httpSender/auth-<user>.js`) which injects the fresh bearer token into
   every API request, then `openapi` (spec import) → `activeScan` (`API-Minimal`) →
   `passiveScan-wait` → `report` (traditional JSON: `zap-api-<user>.json`).
2. `plan-web.yml` (from `plan-web.template.yml`): anonymous `spider` → `passiveScan-wait` →
   `report` (`zap-web.json`).

The gate then parses the three JSON reports, collects every alert (`pluginid`, `riskdesc`,
site), and evaluates it against the baseline below.

Note: the AF `script` job's `action: add` cannot carry a script type ("Script does not
define a type" — verified 2.17.1); the scripts-directory convention (subfolder = type) via
`action: loaddir` is the supported path.

Container plumbing: the plan (in) and report (out) travel through a bind mount of the
git-ignored `e2e/reports/zap/` dir at `/zap/wrk`. The token-bearing `scripts-*/httpSender/`
tree is **copied into the container with `docker cp` after `docker create`** (the plan runs
via `docker start -a`), not read from the mount: on the CI runner (2026-12-24, deterministic
across re-runs) the mounted plan file was visible in the container while the script
subdirectories were not ("Loaded 0 script(s)"); the same mount works on dev machines, so the
scripts avoid the host mount entirely to keep the gate platform-independent. A preflight
container check that the rendered plans are visible in the mount fails the gate early with
a clear message if that assumption ever breaks again.

### Gate proofs (fixture server)

`infra/zap/fixture-server.mjs` is a tiny committed Node HTTP fixture (default port 3999)
used to prove the gate's verdicts without touching the dev stack: it serves the auth
token-mint endpoints, a minimal OpenAPI spec, and a fixed set of responses carrying the
same security headers as the fixed dev stack. `node infra/zap/fixture-server.mjs` (green:
all headers) → `DAST_TARGET=http://localhost:3999 DAST_WEB_TARGET=http://localhost:3999
npm run scan:dast` exits 0 (findings match the Baseline); add `--red` to omit
`X-Content-Type-Options` → rule 10021 is not baselined → exit 1. Rendered plans/reports
still land in the git-ignored `e2e/reports/zap/`.

## Noise policy (baseline-0)

- **Any alert outside the Baseline section fails the gate (exit 1).** A new finding always
  fails the build; baselines shrink over time — no blanket ignores.
- Baseline entries use the repo-wide format `<ruleId> # <justification> #<issue>` — every
  entry needs a justification **and** a tracker issue.
- **First-scan findings are reported, not baselined.** The first real scan
  (2026-12-23) produced the findings listed in "First-scan findings" below; they are a
  pending project decision (fix vs justified baseline with tracker issue) and are NOT
  silently filed as known noise.

### First-scan findings (2026-12-23 — reported in full, per baseline-0 policy)

The first real scan (`npm run scan:dast` against the seeded dev stack) produced the
findings below. **None was silently filed as known noise.** Real issues were fixed in
this same change; the remainder is a pending project decision.

| ruleId | finding | site | risk | resolution |
| --- | --- | --- | --- | --- |
| 10037 | Server Leaks Information via "X-Powered-By" | API + web | Low | **Fixed** — API: `x-powered-by` disabled (`apps/api/src/main.ts`); web: `poweredByHeader: false` (`next.config.ts`) |
| 10021 | X-Content-Type-Options Header Missing | API + web | Low | **Fixed** — `nosniff` on every response (API middleware, web `headers()`) |
| 10038 | Content Security Policy Header Not Set | web | Medium | **Fixed** — CSP set via `next.config.ts` (see Baseline note on inline directives) |
| 10020 | Missing Anti-clickjacking Header | web | Medium | **Fixed** — `X-Frame-Options: DENY` (+ `frame-ancestors 'none'` in CSP) |
| 10044 | Big Redirect Detected (Potential Sensitive Information Leak) | web `/` | Low | **Fixed** — root redirect moved to `apps/web/src/middleware.ts` (empty 307 body instead of the 5.5 KB Next error shell) |
| 10109 | Modern Web Application | web | Informational | **Baselined (2026-12-24, project decision, Fix round 1).** Inherent to the Next.js stack (framework fingerprinting); not fixable in app code — see Baseline. |

Follow-up scan findings (post-fix): the CSP `script-src`/`style-src`
`unsafe-inline` trade-off (rule 10055) and the Next.js stack fingerprint
(rule 10109) are baselined below — both are framework limitations / stack-
inherent, not fixable in app code.

## Baseline

<!-- One entry per line, format: <ruleId> # <justification> #<issue> -->
10055 # CSP script-src/style-src must keep 'unsafe-inline': the Next.js 15 app shell injects inline hydration scripts/styles and the app router has no stable CSP nonce support yet; entry covers the unsafe-inline sub-alerts only (form-action/object-src are defined in next.config.ts) — drop when nonce/hashed CSP is feasible #tbd
10109 # Modern Web Application (Informational) — Next.js framework fingerprint (client-side rendering markers in responses); no security impact, not fixable in app code, stack-inherent, deterministic on every scan #tbd

## Exit codes

`0` — no alerts outside the baseline · `1` — non-baselined alert(s) **or** scanner
failure (plan error, missing/unparseable report, token-mint failure) · `2` — usage error
(bad target URL).

## Cadence

- **main**: part of the `verify` job — build images → Trivy image → E2E → **DAST** → k6
  load smoke (docs 09). Locally: run any time the dev stack is up.
- **Budget ≤ 20 min**: plan hard caps of 420 s + 420 s (API, staff + patient) and 240 s
  (web) plus container start-up and report parsing.
- **Prerequisite**: dev stack running with seeded data — `docker compose up -d` and
  `npm run db:reset` (tokens are minted against the seeded dev identities).

## CI note (Task 9)

- Env: `DAST_TARGET` (default `http://localhost:3001`) and `DAST_WEB_TARGET` (default: the
  `DAST_TARGET` host on port 3000). Compose services run on the CI runner's localhost; the
  `localhost` → `host.docker.internal` rewrite + host-gateway makes the identical command
  work inside the ZAP container.
- Pulls `ghcr.io/zaproxy/zaproxy:latest` (anonymous GHCR pull).
- Artifacts: `e2e/reports/zap/` (git-ignored). Plan failures exit 1 (blocking); the gate is
  blocking per docs 09.
