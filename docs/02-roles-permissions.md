# Roles & Permission Matrix

Enforcement: **API-layer guards** (NestJS guards + policies), never UI-only.
Branch scoping: enforced at the data-access layer — branch-scoped queries always carry the caller's `branch_id` from the session. Super Admin is the only cross-branch role.

Roles: `super_admin`, `branch_admin`, `doctor`, `receptionist` (staff) + `patient` (portal).

## Matrix

`Y` = allowed · `B` = allowed, branch-scoped to caller's branches · `—` = denied

| Permission                                       | super_admin | branch_admin          | doctor                                         | receptionist   | patient                      |
| ------------------------------------------------ | ----------- | --------------------- | ---------------------------------------------- | -------------- | ---------------------------- |
| Manage branches (create/edit)                    | Y           | —                     | —                                              | —              | —                            |
| Manage staff users & roles                       | Y           | B                     | —                                              | —              | —                            |
| Manage doctor profiles (fees, slot duration)     | Y           | B                     | —                                              | —              | —                            |
| Manage doctor schedules                          | Y           | B                     | view own                                       | —              | view public slots            |
| Create/edit patients                             | Y           | B                     | Y (their visits)                               | B              | — (self-profile)             |
| Deactivate patient record (privacy)              | Y           | B                     | —                                              | —              | request via chat             |
| View patient clinical record                     | Y           | B                     | Y (all patients w/ history; cross-branch read) | B (admin view) | self only                    |
| **Audit: every clinical record access logged**   | Y           | Y                     | Y                                              | Y              | n/a                          |
| Book/cancel/modify appointments                  | Y           | B                     | —                                              | B              | self (30-day, 24h rules)     |
| Check-in / mark no-show                          | Y           | B                     | —                                              | B              | —                            |
| Create/complete visits, vitals, notes, diagnosis | Y           | —                     | Y (own visits)                                 | —              | —                            |
| Correction notes on completed visits             | Y           | —                     | Y                                              | —              | —                            |
| Order labs (in visit)                            | —           | —                     | Y                                              | —              | —                            |
| Enter lab results                                | Y           | B                     | Y                                              | B              | —                            |
| Manage lab catalog & prices                      | Y           | B                     | —                                              | —              | —                            |
| Write prescriptions (in visit)                   | —           | —                     | Y                                              | —              | —                            |
| Create/edit invoices                             | Y           | B                     | —                                              | B              | —                            |
| Record payments                                  | Y           | B                     | —                                              | B              | —                            |
| Void invoice / issue refund                      | Y           | Y (own branch)        | —                                              | —              | —                            |
| View invoices (staff)                            | Y           | B                     | own-visit invoices                             | B              | self only (status + amounts) |
| View reports                                     | Y (all)     | B                     | —                                              | —              | —                            |
| Chat inbox: view/reply (as clinic)               | Y           | B                     | —                                              | B              | own thread                   |
| Chat: upload/download files                      | Y           | B                     | —                                              | B              | own thread                   |
| View audit log                                   | Y           | B (own branch events) | —                                              | —              | —                            |
| Manage settings (tax rate, clinic info)          | Y           | B (own branch tax)    | —                                              | —              | —                            |

## Notes

- **Doctor cross-branch read**: patients are global; a doctor may see visit history from either
  branch. Write access is to visits they perform. If the clinic later wants hard branch isolation
  of history, it's a permission flag, not a schema change.
- One user = one role. No role switching in MVP.
- Patients never authenticate with staff credentials; the patient token is a separate claim type and
  can only reach patient-scoped endpoints.
- Permission list is data (seeded, admin-visible) so go-live policy tweaks don't require code.
