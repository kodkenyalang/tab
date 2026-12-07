// Bundle each function in src/api into api/*.js (ESM). Our TypeScript, including the facilitator
// modules it imports, is inlined; @concordium/web-sdk stays external and is installed by Vercel
// from package.json, so there is one copy of the SDK (AGENT.md: SDK objects do not cross copies).
import { build } from 'esbuild';
import fs from 'node:fs';
const entries = fs.readdirSync('src/api').filter((f) => f.endsWith('.ts')).map((f) => `src/api/${f}`);
fs.rmSync('api', { recursive: true, force: true });
await build({
  entryPoints: entries, outdir: 'api', bundle: true, platform: 'node', format: 'esm', target: 'node22',
  external: ['@concordium/web-sdk', '@concordium/web-sdk/*'], logLevel: 'warning',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
console.log('built', entries.length, 'functions into api/');
