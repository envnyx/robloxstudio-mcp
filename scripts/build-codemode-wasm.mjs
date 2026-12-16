#!/usr/bin/env node

/**
 * Builds the Code Mode Starlark sandbox (packages/core/codemode-starlark, Go)
 * into packages/core/assets/codemode-starlark.wasm.gz and vendors the matching
 * Go loader, packages/core/src/vendor/wasm_exec.js. Both must come from the
 * same Go release, which assets/codemode-starlark.json records.
 *
 *   node scripts/build-codemode-wasm.mjs           rebuild the committed files
 *   node scripts/build-codemode-wasm.mjs --check   fail if they differ from a fresh build
 *
 * The build is reproducible (-trimpath, no build id, no VCS stamp), so --check
 * compares the uncompressed WebAssembly byte for byte.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const coreDir = path.join(repoRoot, 'packages', 'core');
const sourceDir = path.join(coreDir, 'codemode-starlark');
const wasmPath = path.join(coreDir, 'assets', 'codemode-starlark.wasm.gz');
const manifestPath = path.join(coreDir, 'assets', 'codemode-starlark.json');
const loaderPath = path.join(coreDir, 'src', 'vendor', 'wasm_exec.js');
const check = process.argv.includes('--check');

const go = (args, env = {}) => execFileSync('go', args, {
  cwd: sourceDir,
  env: { ...process.env, ...env },
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
}).trim();

const goVersion = go(['env', 'GOVERSION']);
const goRoot = go(['env', 'GOROOT']);
const loaderSource = [path.join(goRoot, 'lib', 'wasm', 'wasm_exec.js'), path.join(goRoot, 'misc', 'wasm', 'wasm_exec.js')]
  .find((candidate) => existsSync(candidate));
if (!loaderSource) throw new Error(`wasm_exec.js not found under ${goRoot}`);

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'codemode-starlark-'));
try {
  const output = path.join(tempDir, 'codemode-starlark.wasm');
  go(['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w -buildid=', '-o', output, '.'], {
    GOOS: 'js',
    GOARCH: 'wasm',
    CGO_ENABLED: '0',
  });
  const wasm = readFileSync(output);
  const sha256 = createHash('sha256').update(wasm).digest('hex');
  const manifest = `${JSON.stringify({ goVersion, sha256, bytes: wasm.length }, null, 2)}\n`;
  const loader = readFileSync(loaderSource, 'utf8');

  if (check) {
    const problems = [];
    const committed = existsSync(wasmPath) ? gunzipSync(readFileSync(wasmPath)) : Buffer.alloc(0);
    if (!committed.equals(wasm)) problems.push(`${path.relative(repoRoot, wasmPath)} differs from a fresh build`);
    if (!existsSync(manifestPath) || readFileSync(manifestPath, 'utf8') !== manifest) problems.push(`${path.relative(repoRoot, manifestPath)} is out of date`);
    if (!existsSync(loaderPath) || readFileSync(loaderPath, 'utf8') !== loader) problems.push(`${path.relative(repoRoot, loaderPath)} does not match ${goVersion}`);
    if (problems.length > 0) {
      console.error(`${problems.join('\n')}\nRun node scripts/build-codemode-wasm.mjs with ${goVersion} and commit the result.`);
      process.exit(1);
    }
    console.log(`Code Mode sandbox matches a fresh ${goVersion} build (sha256 ${sha256}).`);
  } else {
    writeFileSync(wasmPath, gzipSync(wasm, { level: 9 }));
    writeFileSync(manifestPath, manifest);
    writeFileSync(loaderPath, loader);
    console.log(`Built ${path.relative(repoRoot, wasmPath)} with ${goVersion} (${wasm.length} bytes, sha256 ${sha256}).`);
  }
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
