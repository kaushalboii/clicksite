#!/usr/bin/env node
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = dirname(__dirname);
const dist = join(root, 'dist');
const debug = process.argv.includes('--debug');

console.log(`Building ClickSite (${debug ? 'debug' : 'release'})...`);

// 1. Ensure icons exist (generate with zero-dep Python script if missing).
if (!existsSync(join(root, 'icons', 'icon128.png'))) {
  console.log('→ Generating icons...');
  execSync('python3 scripts/generate-icons.py', { cwd: root, stdio: 'inherit' });
}

// 2. Compile Rust/WASM engine to wasm32-unknown-unknown.
console.log('→ Compiling Rust/WASM engine...');
const profileFlag = debug ? '' : '--release';
execSync(`cargo build --manifest-path engine/Cargo.toml --target wasm32-unknown-unknown ${profileFlag}`, {
  cwd: root,
  stdio: 'inherit',
});

const wasmSrc = join(
  root,
  'engine',
  'target',
  'wasm32-unknown-unknown',
  debug ? 'debug' : 'release',
  'clicksite_engine.wasm',
);
if (!existsSync(wasmSrc)) {
  throw new Error(`Expected compiled WASM artifact at ${wasmSrc}`);
}

// 3. Assemble clean unpacked extension directory in dist/.
rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, 'wasm'), { recursive: true });

cpSync(join(root, 'manifest.json'), join(dist, 'manifest.json'));
cpSync(join(root, 'icons'), join(dist, 'icons'), { recursive: true });
cpSync(join(root, 'src'), join(dist, 'src'), { recursive: true });
cpSync(wasmSrc, join(dist, 'wasm', 'clicksite_engine.wasm'));

const wasmKb = (statSync(join(dist, 'wasm', 'clicksite_engine.wasm')).size / 1024).toFixed(1);
console.log(`\n✓ Built dist/ cleanly! (WASM engine: ${wasmKb} KB)`);
console.log('  Load unpacked in Chrome: chrome://extensions → Developer mode → Load unpacked → dist/');
