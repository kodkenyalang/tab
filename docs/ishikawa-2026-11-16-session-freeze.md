# Ishikawa: two sessions froze while installing the contract toolchain (16 Nov 2026)

## Problem
Two working sessions on 16 Nov (01:56 and 07:18 UTC) stopped responding a few minutes after starting `cargo install --locked cargo-concordium` in the background. Neither session produced output after that, and `cargo-concordium` was never installed, so D-020 slipped from 15 Nov to 17 Nov.

## What was seen
- Both transcripts end while the install is still compiling. The last action of the second one is writing `spikes/d020_ledger_testnet.mjs`; no reply followed.
- The machine is a WSL 2 VM with **3.7 GiB RAM, 1 GiB swap and 12 cores**.
- Cargo runs one `rustc` per core by default. `cargo-concordium` pulls in a large dependency tree (wasm interpreter, Concordium base crypto); several of those crates need hundreds of MB each to compile in release mode, and the editor session itself held about 450 MB.
- No `cargo-concordium` binary was left in `~/.cargo/bin`. Kernel logs were not readable from the session, so the out-of-memory kill is inferred, not seen.

## Fishbone

```
Spec ─────────── (none)
SDK/tools ─────── cargo install builds from source; ~300 crates; release profile
Chain ─────────── (none)
Our code ──────── (none)
Environment ───── 3.7 GiB RAM, 1 GiB swap, 12 cores → 12 parallel rustc → memory exhausted;
                   WSL VM stalls instead of failing one process
Assumptions ───── "installing a cargo tool is cheap"; a prebuilt binary was never looked for
                                                                     ──► session freezes
```

## Root cause
Cargo's default parallelism (one job per core) on a 12-core VM with 3.7 GiB of memory. The wasted time came from an assumption: nobody checked whether a prebuilt binary existed.

## Countermeasures (applied 17 Nov)
1. **Don't compile tools that ship binaries.** `cargo-concordium` 5.0.0 is published for x86_64 Linux on GitHub (`Concordium/concordium-smart-contract-tools`, tag `releases/cargo-concordium/5.0.0`). Downloaded, sha256 `2c35679b…fa94ab` checked against the release, and installed to `~/.cargo/bin` in under a minute. Plus `rustup target add wasm32v1-none`.
2. **Cap cargo's parallelism for our own builds.** `contracts/.cargo/config.toml` sets `jobs = 2` and turns off debug info in release builds.
3. **Fence the heavy build.** Contract builds and tests run inside `systemd-run --user --scope -p MemoryMax=2500M -p MemorySwapMax=0`, so a runaway build is killed on its own instead of stalling the VM.

## Result
The contract test build (concordium-smart-contract-testing and its dependencies, about 290 crates) completed in 1 min 52 s. Memory in use peaked around 1.2 GiB of 3.7 GiB, with no swap. No freeze.

## Follow-up
- Optional, on the Windows side: raise the WSL memory limit in `%UserProfile%\.wslconfig` (`[wsl2]` `memory=6GB`, `swap=4GB`). Not changed by us.
