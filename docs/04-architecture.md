# System Architecture

## Context

A single-VPS, multi-branch clinic system. Two web portals (staff, patient) served by one Next.js
app; one NestJS API (REST + WebSockets) over PostgreSQL, with S3-compatible object storage for
files and one SMS gateway for OTP/reminders.

```mermaid
flowchart LR
    subgraph Clients
        S[Staff browser<br/>Next.js /staff]
        P[Patient browser<br/>Next.js /patient]
    end

    subgraph VPS["Single VPS (Docker Compose)"]
        C[Caddy<br/>TLS / HSTS / rate-limit]
        subgraph App["api container (NestJS)"]
            REST[REST API<br/>OpenAPI]
            WS[WebSocket<br/>chat + live appts]
            JOB[Job runner<br/>cron + Postgres jobs table]
            PDF[PDF gen<br/>AR/EN]
        end
        DB[(PostgreSQL<br/>+ WAL)]
    end

    R2[(Object storage<br/>S3/R2<br/>presigned URLs)]
    SMS[SMS gateway<br/>1 provider]

    S -->|HTTPS| C
    P -->|HTTPS/WSS| C
    C --> REST
    C --> WS
    REST --> DB
    WS --> DB
    JOB --> DB
    REST -->|presigned| R2
    P -->|presigned| R2
    JOB --> SMS
    REST -.health/metrics.-> MON[Monitoring<br/>Sentry + uptime]
```

## Decisions (see `docs/adr/`)

- **ADR-0001** TypeScript end-to-end (Next.js + NestJS) — one language, shared types, hiring.
- **ADR-0002** PostgreSQL as the single datastore (relational, transactions, one backup story).
- **ADR-0003** Multi-branch via `branch_id` scoping; patients global, operational data branch-scoped.
- **ADR-0004** REST + OpenAPI (no GraphQL) — simpler at this scale, typed clients from the spec.
- **ADR-0005** Auth: staff email/phone + password (Argon2id) → JWT access (15m) + rotating refresh (7d); patient phone + SMS OTP → same JWT pair. RBAC + branch scoping in API/data layer.
- **ADR-0006** Postgres-backed job table + cron (no Redis broker) — ~200 lines, debuggable, zero extra infra.
- **ADR-0007** In-process WebSockets (same NestJS process) — single node for MVP; broker is the scaling path.
- **ADR-0008** S3-compatible object storage (MinIO dev, R2 prod), presigned short-lived URLs; PHI never in app volume.
- **ADR-0009** Docker Compose on a single VPS + Caddy; GitHub Actions CI/CD. No K8s/Terraform in MVP.
- **ADR-0010** Lock-after-complete clinical records + append-only audit log (DB-enforced write protection).

## Data flow (hot path)

1. Booking: client → REST `POST /appointments` → service validates slot free under advisory lock →
   transaction inserts appointment → triggers notification job (confirm SMS) → returns 201.
2. Chat: client → WS `chat:send` → service persists message → fans out to recipient sockets +
   writes in-app notification → (job) SMS ping to staff.
3. Reminder: cron (daily ~08:00) → job runner scans today's `scheduled` appointments → inserts
   `notify` jobs → worker sends SMS + in-app, marks sent/failed with retry.

## Scaling path (documented, not built)

- **2+ API nodes:** move WS to Redis pub/sub (or sticky sessions), job runner becomes a separate
  container with a claim loop (already row-locked, so it's safe to run in N copies).
- **DB growth:** read replicas; partition `chat_messages`/`audit_log` by month when they pass ~10M rows.
- **Multi-VPS/region:** Terraform + managed Postgres; no schema changes needed.

## Environments

| Env     | Purpose                    | Infra                                      | Data                  |
| ------- | -------------------------- | ------------------------------------------ | --------------------- |
| dev     | local                      | Docker Compose (api, web, postgres, minio) | seed/fake             |
| staging | pre-prod, one-click deploy | VPS #1, same compose                       | fake + restore drills |
| prod    | live                       | VPS #2, Caddy + auto-TLS                   | real (post go-live)   |
