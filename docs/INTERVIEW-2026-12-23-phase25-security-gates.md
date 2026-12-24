# Grill Me Results

Generated: 2026-12-23T07:17:54.421Z

## Plan

i wna to build plan to add new phase to origanl plan before phase 3 ,
we want to add SAST DAST trivy scanning , automated testing and we need to add thoise when i agent review his work as done when those all greean no warnrning or anything from them , you can sue suiperpowersjills as you want , and any skills suitbae and please update agent.md

## Shared Understanding

Add **Phase 2.5 — Security & Quality Gates** between the completed Phase 2 (Clinical, merged to main 2026-12-23) and Phase 3 (Billing/Reports/Chat). The phase introduces the automated security and quality gates that also become the mandatory "agent done-gate": an agent may NOT declare work done unless the local fast gates pass (typecheck, lint with zero warnings, full test suite, Semgrep, Trivy fs) AND the CI run is green including DAST.

Scope decided:
- **SAST:** Semgrep via GitHub Action on every PR (no account/secrets). `npm audit` (SCA) is added to CI regardless — already mandated by AGENTS.md §E but never wired in.
- **DAST:** OWASP ZAP baseline scan against the booted stack, on **main only** (~15–25 min, keeps PRs fast).
- **Trivy:** filesystem/deps scan + secrets scan on every PR; Docker image scan on main (images are only built there).
- **Strictness:** zero tolerance — lint warnings, SAST findings, and Trivy findings fail the build; a versioned baseline file holds documented false positives only (each entry: justification + tracker issue). New findings always fail.
- **Automated testing:** implement the E2E Playwright core loops (the 5 loops already designed in docs/08) + k6 load smoke, wired into main-branch CI.
- **Docs:** AGENTS.md (§E Security, §G Testing, §H DevOps, §I AI Agent Rules, §M Definition of Done) + docs/08, docs/09, docs/10-roadmap are updated NOW as a docs-only change with plan approval, per repo convention (design docs describe approved design pre-implementation).

**Phase gate (COMPLETE):** all scan/test jobs green on PR + main, zero findings outside the baseline, E2E + k6 load smoke passing on main, and the OWASP ASVS L1 checklist re-run (doc 07 "re-run each phase" rule).

Discovery facts established during the interview (not user decisions): Phase 2 complete and on main; current ci.yml = typecheck→lint→tests→build only; no SAST/DAST/Trivy/npm-audit/E2E/k6 exists anywhere yet; plans convention = docs/superpowers/plans/<date>-<slug>.md; local env has Docker only (Semgrep/Trivy run via Docker images); vitest requires --pool=forks in this environment.

## Questions and Answers

### 1. How should the new phase be numbered?

**Recommended answer:** Phase 2.5 — zero renumbering; roadmap, Obsidian vault, and backlog all reference Phase 3/4 by number.

**User answer:** Phase 2.5 — Security & Quality Gates (recommended)

**Status:** resolved

**Notes:** Insert between Phase 2 (complete, merged 0e11db9) and Phase 3 (Billing/Reports/Chat).

### 2. Which SAST tool?

**Recommended answer:** Semgrep via GitHub Action — free, no account/secrets, CI-native, good TS/NestJS coverage. npm audit (SCA) added regardless per AGENTS.md §E.

**User answer:** Semgrep (recommended)

**Status:** resolved

### 3. Which DAST tool/profile?

**Recommended answer:** OWASP ZAP baseline scan — passive + light active, low false-positive noise, standard CI DAST profile.

**User answer:** ZAP baseline scan (recommended)

**Status:** resolved

### 4. When does DAST run?

**Recommended answer:** On main only — needs full stack booted, ~15–25 min; keeps PRs fast. SAST+Trivy gate every PR.

**User answer:** main branch only (recommended)

**Status:** resolved

### 5. What should Trivy scan?

**Recommended answer:** fs/deps scan on PR + Docker image scan on main (images built there) + secrets scan on PR.

**User answer:** fs+secrets on PR, image on main (recommended)

**Status:** resolved

### 6. Strictness policy for 'all green, no warnings'?

**Recommended answer:** Zero-tolerance + versioned baseline for documented false positives; every baseline entry needs justification + tracker issue; new findings still fail the build.

**User answer:** Zero tolerance + versioned baseline (recommended)

**Status:** resolved

### 7. What does 'automated testing' in this phase cover?

**Recommended answer:** Implement E2E Playwright core loops (5 loops from doc 08) + k6 load smoke, wired into main-branch CI.

**User answer:** E2E Playwright (5 core loops) + k6 load smoke (recommended)

**Status:** resolved

### 8. What must an agent verify before declaring work done?

**Recommended answer:** Run all locally-runnable gates (typecheck, lint zero-warnings, full tests, Semgrep, Trivy fs) AND confirm CI green including DAST.

**User answer:** Local fast gates + CI green incl. DAST (recommended)

**Status:** resolved

### 9. When do the AGENTS.md (+ docs/08, docs/09, roadmap) updates land?

**Recommended answer:** Now, as a docs-only change with plan approval — repo convention is design docs describe approved design before implementation.

**User answer:** Now, with the plan approval (recommended)

**Status:** resolved

### 10. What makes this phase COMPLETE (roadmap gate)?

**Recommended answer:** All scan/test jobs green on PR + main, zero findings vs baseline, E2E + k6 pass on main, ASVS L1 checklist re-run (doc 07 rule).

**User answer:** All jobs green + zero findings vs baseline + E2E/k6 pass + ASVS L1 re-run (recommended)

**Status:** resolved

## Agreed Decisions

- New phase numbered 'Phase 2.5 — Security & Quality Gates' (no renumbering of Phase 3/4).
- SAST: Semgrep via GitHub Action on every PR; npm audit (SCA) added to CI as well (already mandated by AGENTS.md, missing).
- DAST: OWASP ZAP baseline scan.
- DAST runs on main branch only; SAST+Trivy gate every PR.
- Trivy: fs/deps + secrets scan on PR, Docker image scan on main.
- Strictness: zero tolerance (lint warnings and any finding fail the build) with a versioned baseline file for documented false positives, each entry requiring justification + tracker issue.
- Automated testing in-phase scope: E2E Playwright 5 core loops (per docs/08 design) + k6 load smoke on main.
- Agent done-gate: local fast gates (typecheck, lint zero-warnings, full tests, Semgrep, Trivy fs) AND CI green including DAST — no done-claim otherwise.
- AGENTS.md + docs/08/09/10 updated now as a docs-only change with plan approval.
- Phase gate: all jobs green PR+main, zero findings vs baseline, E2E+k6 pass on main, ASVS L1 checklist re-run.

## Open Risks

- First Trivy/Semgrep runs will produce unknown volumes of findings and false positives — initial remediation + baseline authoring is real work; estimate will only be known after the first run.
- ZAP baseline vs OTP login: patient portal auth (phone + SMS OTP, rate-limited 5/min/15/hr) may interfere with or be skipped by DAST flows; plan needs a dedicated DAST test user (dev DEV_OTP hook) and explicit scan scope (API + web login surface).
- Local done-gate depends on Docker being up (Semgrep/Trivy via Docker images); Docker Desktop has restarted spontaneously in this environment before — agent must detect and recover, not skip the gate.
- E2E against a seeded CI stack needs deterministic seed state — the known 'seed wipe script' backlog item likely becomes a prerequisite.
- Known deferred bug PatientOtpService.resolveIdentity P2002 (duplicate patient on existing phone, no linked user) may surface in E2E patient flows; it is a Phase-1 defect currently parked in the Phase-3 backlog.
- k6 load smoke on GitHub-hosted runners has variable CPU; the doc-08 target (availability p95 < 300ms) may need a CI-tuned threshold to avoid flaky gates.
- PR #2 review backlog items (Arabic staff names, etc.) remain Phase 3 scope — this phase must not mix them in.

## Next Decision Needed

None from the interview — all 10 decisions resolved. Next step (outside grill-me): write the Phase 2.5 implementation plan in docs/superpowers/plans/2026-12-23-phase25-security-gates.md and perform the docs-only AGENTS.md/docs/08/docs/09/roadmap updates per the agreed decision.
