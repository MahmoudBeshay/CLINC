# Clinic Management System (CMS)

Web-based clinic management platform (Egypt) for one clinic with 2 branches: patients,
appointments, visits, labs, prescriptions, billing, reports, notifications, and a patient
portal. Role-based staff access. **Status: Phase 1 complete** — see `docs/10-roadmap.md`.

Design docs live in `docs/`; binding architecture decisions in `docs/adr/README.md`;
operating rules for humans and AI agents in `AGENTS.md`.

## Stack

TypeScript end-to-end · `apps/api` NestJS 11 + Prisma 6 + PostgreSQL 16 · `apps/web` Next.js 15
(AR/EN, RTL-first) · `packages/shared` shared types · Docker Compose · GitHub Actions CI.

## Prerequisites

- Node.js >= 22 (24 recommended), npm (workspaces)
- Docker + Docker Compose (for the database and the full stack)
- A `.env` file at the repo root — copy `.env.example` and fill the JWT secrets
  (`openssl rand -hex 32` works for the 32+ char secrets)

## Run the full stack in Docker (recommended for localhost)

```sh
docker compose up --build
```

That starts postgres (with the `cms_app` role + `cms`/`cms_test` databases created on first boot),
the API on **http://localhost:3001** (runs `prisma migrate deploy` on boot), and the web on
**http://localhost:3000** with the patient and staff portals.

- Dev patient login: phone `+201002000001`, code `123456` (the `DEV_OTP` dev-only override —
  ignored in production).
- Dev staff login: `+201001000002` / `Dev-Only-Password-123!` (branch admin A) — see
  `apps/api/prisma/seed.ts` for the full list. Run `docker compose exec api npm run prisma:seed`
  after first boot to seed dev identities.
- Stop everything: `docker compose down` (add `-v` to also drop the database volume — **destructive**).

> The Docker images are dev images (the API image keeps the full dependency tree so the prisma
> CLI can run migrations at boot). Stop any native dev servers (`npm run start:dev`,
> `npm run dev -w @cms/web`) first — both workflows use the same ports.

## Run natively (alternative dev workflow)

```sh
docker compose up -d postgres        # database only
npm run prisma:deploy -w @cms/api    # apply migrations to the dev DB
npm run prisma:seed -w @cms/api      # dev identities (first time)
npm run start:dev -w @cms/api        # API on :3001 (watch mode)
npm run dev -w @cms/web              # web on :3000
```

## Tests

```sh
docker compose up -d postgres        # tests need the cms_test database
npm test -w @cms/api                 # unit + API/integration (Vitest, real Postgres)
npm run typecheck                    # strict TS across all workspaces
npm run lint                         # ESLint (flat config)
```

CI (`.github/workflows/ci.yml`) runs the same gates on every PR to `main`; nothing reaches
`main` without a green pipeline. See `docs/08-testing-strategy.md` and `docs/09-devops.md`.

## Security gates

Phase 2.5 quality gates (design: `docs/09-devops.md` §Security scanning). Scanner commands run
through `scripts/security-gates.mjs` with Docker images, so local (Windows) and CI (ubuntu)
behavior is identical — no local scanner binaries needed.

| Command                                         | Gate                                                      | Prerequisite                                                                                                                          |
| ----------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run audit`                                 | dependency audit (moderate+) vs versioned `.sca-baseline` | none                                                                                                                                  |
| `npm run scan:sast`                             | Semgrep SAST over `src/` dirs (any finding fails)         | Docker                                                                                                                                |
| `npm run scan:trivy:fs`                         | Trivy lockfile vulns + committed secrets (MEDIUM+ fails)  | Docker                                                                                                                                |
| `npm run e2e`                                   | Playwright core loops (`e2e/`, workers: 1)                | full stack up + **fresh seed**: `docker compose up -d && npm run db:reset`, and `npx playwright install chromium` (once, from `e2e/`) |
| `node scripts/security-gates.mjs load` / `dast` | k6 load smoke / ZAP DAST baseline (CI `main` only)        | later Phase 2.5 tasks (stubs today)                                                                                                   |

The E2E gate needs a reset database before every run (`npm run db:reset`): the patient loop owns
phone `+201002000001` and the OTP rate limit is 5 req/min/phone, which is why the suite runs
single-worker. The CI `verify` job runs `npm run e2e` exactly as documented here.

## Documentation

| Doc                            | What                                   |
| ------------------------------ | -------------------------------------- |
| `docs/01-prd.md`               | Requirements, users, non-goals         |
| `docs/02-roles-permissions.md` | RBAC matrix                            |
| `docs/03-workflows.md`         | End-to-end workflows (W1–W8)           |
| `docs/04-architecture.md`      | System architecture                    |
| `docs/05-data-model.md`        | ERD & schema                           |
| `docs/06-api-design.md`        | REST API + error codes                 |
| `docs/07-threat-model.md`      | STRIDE threat model, ASVS L1 gate      |
| `docs/08-testing-strategy.md`  | Test strategy                          |
| `docs/09-devops.md`            | DevOps: CI/CD, backups, monitoring     |
| `docs/10-roadmap.md`           | Phases, gates, MVP acceptance criteria |
| `docs/adr/README.md`           | Architecture decision records          |
