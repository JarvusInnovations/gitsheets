#!/usr/bin/env node
// Build rust/gitsheets-wasm into dist/title/gitsheets-title.wasm, the module
// the `gitsheets/title` entry loads. Needs a Rust toolchain with the
// wasm32-unknown-unknown target. CI and the publish workflow run it; `npm run
// build` does not, so work on anything else needs no wasm toolchain.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const target = 'wasm32-unknown-unknown';

// From rust/, so that its .cargo/config.toml applies.
const cwd = at('../../../rust');
execFileSync('cargo', ['build', '--locked', '-p', 'gitsheets-wasm', '--profile', 'wasm', '--target', target], {
  cwd,
  stdio: 'inherit',
});
const { target_directory } = JSON.parse(
  execFileSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], { cwd, maxBuffer: 64 * 1024 * 1024 }),
);

mkdirSync(at('../dist/title'), { recursive: true });
const out = at('../dist/title/gitsheets-title.wasm');
copyFileSync(`${target_directory}/${target}/wasm/gitsheets_wasm.wasm`, out);
console.log(`${out}: ${statSync(out).size} bytes`);
