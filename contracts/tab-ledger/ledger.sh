#!/usr/bin/env bash
# Build or test the tab-ledger contract.
#   ./ledger.sh build   -> concordium-out/module.wasm.v1 (schema embedded)
#   ./ledger.sh test    -> unit + integration tests on a local test chain
#   ./ledger.sh verifiable -> verifiable build in Docker (concordium/verifiable-sc-wasm32v1:1), then
#                          checks it with verify-build. Output: concordium-out/module.wasm.v1 and .tar (D-027)
# Runs inside a memory fence where systemd is available, so a heavy build is killed on its own
# instead of freezing a small VM (docs/ishikawa-2026-11-16-session-freeze.md). Parallel jobs are
# capped in ../.cargo/config.toml.
set -euo pipefail
cd "$(dirname "$0")"
OUT=concordium-out/module.wasm.v1
case "${1:-}" in
  build) cmd=(cargo concordium build --out "$OUT") ;;
  test)
    # The tests deploy a stand-in CIS-8004 registry (../mock-registry) next to the ledger (D-031).
    (cd ../mock-registry && cargo concordium build --out concordium-out/module.wasm.v1 >/dev/null)
    cmd=(cargo concordium test --out "$OUT") ;;
  verifiable)
    # The build runs in the image's container with the host's rustc version. 1.85.1 is the toolchain
    # inside concordium/verifiable-sc-wasm32v1:1. Needs: rustup toolchain install 1.85.1 --target wasm32v1-none
    export RUSTUP_TOOLCHAIN="${LEDGER_VERIFIABLE_RUST:-1.85.1}"
    cargo concordium build --verifiable --out "$OUT"
    exec cargo concordium verify-build --module "$OUT" --source "$OUT.tar" ;;
  *) echo "usage: $0 build|test|verifiable" >&2; exit 2 ;;
esac
command -v cargo-concordium >/dev/null || { echo "cargo-concordium not found: see AGENT.md 'Contract toolchain'" >&2; exit 1; }
if command -v systemd-run >/dev/null && systemd-run --user --scope -q true 2>/dev/null; then
  exec systemd-run --user --scope -q -p MemoryMax="${LEDGER_MEM:-2500M}" -p MemorySwapMax=0 "${cmd[@]}"
fi
exec "${cmd[@]}"
