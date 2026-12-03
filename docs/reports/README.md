# Reports

Security, money-engine and readiness reports, newest first.

These used to sit in the repository root: 24 files, ~7,300 lines, listed
alphabetically alongside `README.md`, with nothing saying which ones were
current. Several supersede each other — "ROUND26_HARDER_SWEEP" is only
meaningful if you know it came after ROUND22. That ordering was in the
filenames and nowhere else.

**Current state of security work:** `SECURITY_PENTEST_REPORT.md`. It is
cumulative and carries a Round N section per pass. Start there.

| File | What it covers |
|---|---|
| `INCIDENT_2026-12-03_DEPOSIT_AND_PAYOUT.md` | **Live incidents.** Deposit refused with a plan present; withdrawal debited but never paid (no scheduler). Includes the outstanding UGX 2,500. |
| `SECURITY_PENTEST_REPORT.md` | Cumulative security record. Rounds 1–4. **Start here.** |
| `AUDIT_2026-11-30.md` | Full application audit: routes, RLS, money paths. |
| `MONEY_ENGINE_PENTEST_REPORT.md` | Money engine attack surfaces. |
| `ROUND29_MONEY_READINESS.md` | Most recent money readiness assessment. |
| `ROUND28_ALL_ISSUES.md` | Consolidated issue list from that pass. |
| `ROUND25_CLOSED_OUT.md` | Which findings were closed, and how. |
| `ROUND23_STATE_MACHINE.md` | Loan/withdrawal state transitions. |
| `ROUND22_HARDER_PENTEST.md` | Adversarial pass after ROUND21. |
| `ROUND21_PAYOUT_PENTEST.md` | Payout path. |
| `ROUND19_CHALLENGE.md` | Self-challenge of earlier conclusions. |
| `ROUND18_FULL_PATH_REVERIFICATION.md` | End-to-end re-verification. |
| `WITHDRAWAL_REVIEW_ROUND13.md`, `WITHDRAWAL_REVIEW_ROUND15.md`, `WITHDRAWAL_CONTROLS_2026-12-01.md` | Withdrawal-specific reviews. |
| `ROUND10_AUDIT.md`, `ROUND10_READINESS.md` | Money engine rebuild round. |
| `ROUND16_LOANS_AUDIT_RECONCILIATION.md`, `ROUND17_NAJIKI_CONTRACT_AND_LOANS.md` | Loans + NaJiki contract. |
| `ROUND20_CONNECTIVITY_ANSWER.md` | NaJiki connectivity. |
| `ROUND24_AUTHENTICATED_ROLE.md` | What `authenticated` can actually reach. |
| `ROUND26_HARDER_SWEEP.md`, `ROUND27_PAYOUT_SWEEP.md` | Follow-up sweeps. |
| `LIVE_APPLY_2026-12-01.md` | What was applied to the live database when. |
| `SELF_CHALLENGE_2026-12-01.md` | Deliberate attempt to break earlier claims. |

For how to roll anything back, see `docs/rollback/`.
