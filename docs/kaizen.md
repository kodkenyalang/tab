# Kaizen log

One line per session: what slowed us down, and one small fix to apply next session (AGENT.md §18).

| Date | What slowed us down | Fix |
|---|---|---|
| 2026-11-14 | Two fault-injection cases passed for the wrong reason: the voucher was refused by an earlier rule than the one under test. Two test expectations were also wrong because SDK values (`CcdAmount`, `AccountAddress`) do not stringify to the raw number or address. | Assert the exact refusal reason in every negative test, never just "refused". Read SDK value objects through their fields (`.microCcdAmount`, `.address`). |
| 2026-11-16 | Two sessions froze while `cargo install cargo-concordium` compiled with 12 parallel jobs on a 3.7 GiB VM. A day of contract work was lost, and the voucher `/2` changes sat uncommitted across both freezes. | Before compiling a tool, look for a release binary. Run heavy builds through a memory fence (`ledger.sh`), with cargo capped at 2 jobs. |
| 2026-11-17 | The first testnet script would have failed: it handed `AccountAddress` objects from the spikes copy of the SDK to the facilitator's client, which refuses them. The script had been written but never run. | In spikes, give the facilitator's code strings, never SDK objects. Run a new script with a read-only call before it sends anything. |
| 2026-11-21/22 | A library hash function was trusted for the write-ahead record without checking it against the chain. The first real crash test sent a transfer under a different hash, the service lost track of it, and the test script then hung because it waited for an exit that never came. The docs were also marked "verified on testnet" before the trace finished. | Pin every hash or encoding we precompute to a value the chain itself reported, in a unit test. Give every wait in a testnet script a timeout. Write "verified" only after the run's RESULT line. |
