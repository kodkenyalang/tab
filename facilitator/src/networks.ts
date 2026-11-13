// Network constants. Verified on 2026-11-13 (see docs/genchi-2026-11-13-d001-d002.md).
// Poka-yoke: Tab signs on testnet only. There is no mainnet signing path in this repo.
export const TESTNET = {
  caip2: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
  grpcHost: 'grpc.testnet.concordium.com',
  grpcPort: 20000,
  cis8004: { index: 12802n, subindex: 0n },
  cis8: { index: 12801n, subindex: 0n },
  explorerTx: (hash: string) => `https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=${hash}`,
} as const;
