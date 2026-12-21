# DevOps & Deployment Architecture

Single VPS, Docker Compose, GitHub Actions. Deliberately small — the upgrade path is documented,
not pre-built.

## Topology

```
GitHub repo
   │  push / PR
   ▼
GitHub Actions
   ├─ CI (all PRs): typecheck → lint → unit → API/integration (Postgres testcontainer) → build image
   ├─ main: + E2E (Compose) + load smoke → push image → deploy STAGING (SSH)
   └─ tag v*: deploy STAGING → manual approval → deploy PROD (SSH)
   ▼
VPS (Hetzner or Egypt/regional host at go-live)
   └─ docker compose (Caddy → api → Postgres; R2 external; SMS external)
```

## Environments

- **dev**: local `docker compose up` (api, web, postgres, minio). Seed script on first boot.
- **staging**: VPS #1, full stack, one-click from Actions. Restore drills + E2E run here.
- **prod**: VPS #2, Caddy auto-TLS (Let's Encrypt) + HSTS. Real data only post go-live.
- Env config via `.env` per environment; secrets in GitHub Actions (prod) / on the box (dev/staging).

## Images & build

- Multi-stage Dockerfile per app (deps → build → slim runtime, non-root user).
- Image tagged by git SHA; compose pins the SHA (reproducible deploys, instant rollback = previous tag).
- **Dev images (shipped Phase 1):** `apps/api/Dockerfile` and `apps/web/Dockerfile`, build
  context = repo root (npm workspaces). The API image keeps the full dependency tree (incl. the
  prisma CLI) so `migrate deploy` runs at boot; it is a localhost dev image, not a production
  image — production image slimming is post-MVP. Web uses Next standalone output; the browser
  API URL is baked in at build time (`NEXT_PUBLIC_API_URL` compose build arg).

## CI/CD pipeline (`.github/workflows/ci.yml` + `deploy.yml`)

- PR: CI matrix, artifacts = test report + OpenAPI spec diff.
- main → staging auto; `v*` tag → prod after approval.
- Deploy step: SSH → `docker compose pull && up -d` (zero-config blue/green not needed at this scale; a brief drain is acceptable).
- **Rollback**: redeploy previous SHA tag. Documented, one command.

## Infrastructure as Code

- Compose files + Caddyfile in-repo = IaC for MVP (ADR-0009).
- **Phase-2 upgrade**: Terraform for VPS + managed Postgres + DNS; no app change.

## Backups & disaster recovery (acceptance #8)

- **Daily** 03:00: `pg_dump` → encrypt (age) → upload R2. Retain 30 daily + 12 monthly.
- **Weekly**: `pg_basebackup` (consistent point-in-time base) → R2.
- **Object storage**: R2 versioning on for the PHI bucket.
- **Restore drill**: script + runbook; monthly in staging, verified by checksum/rowcount.
- **RPO ≈ 24h, RTO ≈ hours** (stated, not a SLA fantasy).
- Runbook: detect (uptime/Sentry) → contain → restore (steps) → verify → postmortem.

## Monitoring & logging

- **Logs**: pino JSON → stdout → `docker logs` (MVP) → Loki (phase 2). PHI redaction enforced (test).
- **Metrics**: `/metrics` (Prometheus format) for HTTP + job-queue depth + SMS failures.
- **Errors**: Sentry (web + api), PII scrubber on.
- **Uptime**: Better Stack / Uptime Kuma against `/health` + a booking-page check; alert to SMS/phone.
- **Alerts (MVP set)**: disk >80%, DB down, job-queue age >15min, SMS failure rate >5%, Sentry spike.

## Release & change management

- Small increments, feature-flag-free (deploy is fast enough); migrations run in CI before deploy
  (fail-fast if a migration breaks).
- DB migrations: single forward-only file per change, reviewed; no destructive migrations without a
  backup gate.

## Secrets management

- Actions secrets for prod; `.env` files elsewhere; rotation runbook (JWT keys, DB, R2, SMS). No
  secrets in images, logs, or VCS.
