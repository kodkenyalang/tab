# Kaizen log

One line per session: what slowed us down, and one small fix to apply next session (AGENT.md §18).

| Date | What slowed us down | Fix |
|---|---|---|
| 2026-11-14 | Two fault-injection cases passed for the wrong reason: the voucher was refused by an earlier rule than the one under test. Two test expectations were also wrong because SDK values (`CcdAmount`, `AccountAddress`) do not stringify to the raw number or address. | Assert the exact refusal reason in every negative test, never just "refused". Read SDK value objects through their fields (`.microCcdAmount`, `.address`). |
