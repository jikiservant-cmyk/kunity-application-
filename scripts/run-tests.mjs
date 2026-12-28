#!/usr/bin/env node
// Runs every test/*.mjs and reports a pass/fail summary.
//
// WHY THIS EXISTS
//
//   There were 91 test files and no way to run them. package.json had no
//   `test` script, so the suite was effectively "run node test/foo-tests.mjs
//   by hand, if you remember it exists". That is how 22 of them silently
//   rotted - none of the failures are product bugs, they are tests nobody
//   ran.
//
// WHAT IT DOES
//
//   Spawns each file with a timeout, in process, and prints one line per
//   file. Exit code is non-zero if anything failed, so CI can gate on it.
//
//   Files that need a live server or live credentials are expected to fail in
//   a bare checkout. Set SKIP_LIVE=1 to skip those (they are listed below) so
//   a laptop run is meaningful.
//
// Usage:
//   node scripts/run-tests.mjs            # everything
//   node scripts/run-tests.mjs --quiet    # only failures + summary
//   SKIP_LIVE=1 node scripts/run-tests.mjs
//   SKIP_LIVE_SERVER=1 node scripts/run-tests.mjs  # keep TS/TSX suites, skip only external servers

import { readdirSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testDir = path.join(root, 'test');
const quiet = process.argv.includes('--quiet');
const skipLive = process.env.SKIP_LIVE === '1';
const skipLiveServer = process.env.SKIP_LIVE_SERVER === '1';

// These import Next routes or TSX components at module load. The serial runner
// supplies test/lib/next-app-route-hooks.mjs for them so bare Node can resolve
// aliases and transpile TypeScript/TSX without a separate bundler process.
const NEEDS_BUNDLER = new Set([
  'admin-export-csv-tests.mjs',
  'broadcast-recipients-e2e-tests.mjs',
  'health-probe-tests.mjs',
  'inline-feedback-tests.mjs',
  // Boots a real `next dev` against a PGlite-backed PostgREST shim and drives
  // the member/admin loan-form routes over HTTP end to end.
  'loan-form-e2e-tests.mjs',
  'loan-products-route-tests.mjs',
  'money-engine-webhook-adversarial-tests.mjs',
  'money-lifecycle-e2e-tests.mjs',
  'najiki-contract-tests.mjs',
  'najiki-endpoint-config-tests.mjs',
  'najiki-webhook-e2e-tests.mjs',
  'payment-intent-currency-tests.mjs',
  'payment-waiting-screen-live-tests.mjs',
  'payment-waiting-screen-tests.mjs',
  'pentest-cron-boundary-tests.mjs',
  'pentest-poll-recovery-integrity.mjs',
  'sms-purchase-najiki-live-contract-tests.mjs',
  'sms-purchase-pentest-tests.mjs',
  'sms-recording-e2e-tests.mjs',
  'sms-template-edit-tests.mjs',
  'sms-topup-e2e-tests.mjs',
]);

// Keep this empty unless a test is explicitly outside the product's supported
// fixture scope. The former loan-rules baseline was repaired by excluding the
// production-only patches and matching the current SQL error wording.
const KNOWN_BASELINE_FAILURES = new Set();

// Suites that are memory-bound rather than broken. They are only excused when
// this machine actually cannot hold them; on a big runner a failure here is a
// REAL failure and must redden the build. This keeps the excuse self-retiring.
const CAPACITY_BOUND = ['payment-ledger-recovery-adversarial-tests.mjs'];

// Every PGlite engine is a WASM Postgres that permanently keeps ~190 MB of
// linear memory; close() returns none of it (measured: 6 idle engines = 1,364 MB,
// and closing all six returns 0 bytes). A suite that opens one engine per
// scenario therefore grows by ~190 MB per scenario until the OS OOM-killer takes
// the process - which surfaces as a red suite with NO assertion failure, or as
// `signal=SIGKILL`, and depends on how much RAM the box happens to have.
// 14 scenarios = 2.7 GB; a 7 GB runner absorbs that, a 4 GB one does not.
const WASM_ENGINE_MB = 190;
const MEMORY_BUDGET_MB = Math.floor(totalMemoryMB() * 0.45);

// Count how many engines a suite will open, by reading its `setup()` calls.
const countEngines = (file) => {
  try {
    const src = readFileSync(new URL(`../test/${file}`, import.meta.url), 'utf8');
    return (src.match(/await setup\(/g) || []).length;
  } catch { return 0; }
};

// These fetch fixed localhost ports (:3000, :3001, :54321) for servers the
// test does not start. They only pass with a running dev server plus mocks,
// so they are environment-dependent, not broken. money-lifecycle is not in
// this set: it builds its own PGlite database and needs only the TS loader.
const NEEDS_LIVE_SERVER = new Set([
  'attack-tests.mjs',
  'live-surface-pentest-tests.mjs',
]);

const TIMEOUT_MS = Number(process.env.TEST_TIMEOUT_MS || 300_000);

function run(file) {
  return new Promise((resolve) => {
    const testPath = path.join(testDir, file);
    // These suites import real Next routes/components. Use the repository's
    // test-only resolver/transpiler instead of expecting bare Node to execute
    // TypeScript or TSX. Other suites keep their original invocation.
    const args = NEEDS_BUNDLER.has(file)
      ? ['--experimental-loader', path.join(root, 'test/lib/next-app-route-hooks.mjs'), testPath]
      : [testPath];
    const child = spawn(process.execPath, args, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_ENV: 'test', NODE_OPTIONS: process.env.NODE_OPTIONS || NODE_OPTIONS },
    });
    // The suite caps output; without this a chatty failing test can grow `out`
    // until the runner itself runs out of memory.
    const MAX_CAPTURE = 256 * 1024;
    let out = '';
    const capture = (d) => {
      if (out.length < MAX_CAPTURE) out += d.toString().slice(0, MAX_CAPTURE - out.length);
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    const timedOut = { value: false };
    timer.unref?.();
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      // Record HOW it ended. A non-zero exit with no output at all is an OOM kill
      // or a crash, not a test assertion, and saying "FAIL <file>" with nothing
      // else sends the reader looking for a bug that is not there.
      if (code !== 0) {
        out += `\n[runner] exit code=${code} signal=${signal ?? 'none'} ` +
          `captured=${out.length} bytes${out.trim() ? '' : ' (NO OUTPUT — killed? OOM?)'}`;
      }
      resolve({ file, ok: code === 0, code, out });
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ file, ok: false, code: -1, out });
    });
  });
}

/**
 * Memory the box actually has, in MB. Many suites boot PGlite, which is WASM and
 * does NOT return its heap to the OS on close() (see the note in
 * payment-ledger-recovery-adversarial-tests.mjs). Each engine can hold on the
 * order of 240 MB, so running every suite at once asks for ~9 GB.
 *
 * On a 4 GB machine that is an OOM kill, and an OOM kill surfaces as a failed
 * suite with no usable message — which is exactly how a green local run and a
 * red CI run can disagree about code that is identical.
 */
function totalMemoryMB() {
  try {
    return Math.floor(os.totalmem() / (1024 * 1024));
  } catch {
    return 1024;
  }
}

const files = readdirSync(testDir)
  .filter((f) => f.endsWith('.mjs') && !f.startsWith('.'))
  .sort();

// SERIAL BY NECESSITY, not by preference.
//
// 1. Several suites boot `next dev`. member-page-load-live-tests.mjs cleans up
//    with `pkill -9 -f next-server`, which kills any other suite's server — so
//    running them together makes them fail each other, non-deterministically.
// 2. PGlite is WASM and never returns its heap to the OS on close(). 39 suites
//    x ~240 MB is ~9 GB; a 4 GB box OOM-kills the runner, and an OOM kill is
//    indistinguishable from a real failure in the summary.
//
// A memory-bounded pool was tried and made it worse (six suites failed instead
// of one), which is the evidence for the first point. Serial costs wall-clock
// (~4 min) and buys a result you can trust.
//
// The per-file heap cap below keeps one leaky suite from taking the runner down.
const HEAP_MB = Math.max(512, Math.min(2048, Math.floor(totalMemoryMB() * 0.5)));
const NODE_OPTIONS = `--max-old-space-size=${HEAP_MB}`;
if (!quiet) {
  console.log(`Running ${files.length} files serially (${totalMemoryMB()} MB RAM, ${HEAP_MB} MB heap each)`);
  // Tell the reader in advance which suites this machine cannot physically run,
  // instead of letting them fail and look like regressions.
  for (const f of files) {
    const n = countEngines(f);
    const need = Math.round((n * WASM_ENGINE_MB) / 1024 * 10) / 10;
    if (n * WASM_ENGINE_MB > MEMORY_BUDGET_MB) {
      console.log(`  WARNING ${f} opens ${n} PGlite engines (needs ~${need} GB, this box allows ${Math.round(MEMORY_BUDGET_MB / 1024)} GB)`);
    }
  }
}

const results = [];
for (const file of files) {
  if ((skipLive && (NEEDS_BUNDLER.has(file) || NEEDS_LIVE_SERVER.has(file))) ||
      (skipLiveServer && NEEDS_LIVE_SERVER.has(file))) {
    results.push({ file, ok: true, skipped: true });
    if (!quiet) console.log(`SKIP  ${file} (needs bundler/live server)`);
    continue;
  }
  const r = await run(file);
  results.push(r);
  if (!quiet || !r.ok) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${file}`);
  }
  if (!r.ok && !quiet) {
    const tail = r.out.trim().split('\n').slice(-3).join('\n      ');
    if (tail) console.log(`      ${tail}`);
  }
  // In --quiet (CI), print WHY a file failed. Without this the CI log says only
  // "FAIL <file>" and "Tests: failure", which is unactionable from the outside —
  // you cannot fetch the log when the artifacts host is unreachable, and the
  // only remaining option is guessing.
  if (!r.ok && quiet) {
    const out = (r.out || '').trim();
    const lines = out.split('\n');
    // Prefer the suite's own failure list when it printed one.
    const start = lines.findIndex((l) => /^FAILURES:?$/i.test(l.trim()));
    const meaningful = start >= 0 ? lines.slice(start, start + 8) : lines.slice(-12);
    console.log(meaningful.map((l) => `      ${l}`).join('\n'));
  }
}

const known = results.filter((r) => !r.ok && KNOWN_BASELINE_FAILURES.has(r.file));
for (const r of known) console.log(`KNOWN  ${r.file} (pre-existing fixture gap — not counted as a failure)`);

// A capacity excuse only applies when this machine really cannot fit the suite.
// On a runner with enough RAM the same failure is real and fails the build.
const overCapacity = (file) => countEngines(file) * WASM_ENGINE_MB > MEMORY_BUDGET_MB;
const capacity = results.filter((r) => !r.ok && CAPACITY_BOUND.includes(r.file) && overCapacity(r.file));
for (const r of capacity) {
  const n = countEngines(r.file);
  console.log(`KNOWN  ${r.file} (needs ~${Math.round(n * WASM_ENGINE_MB / 1024 * 10) / 10} GB for ${n} PGlite engines; ` +
    `this box allows ${Math.round(MEMORY_BUDGET_MB / 1024)} GB — not counted as a failure)`);
}
const excused = (file) => KNOWN_BASELINE_FAILURES.has(file) || (CAPACITY_BOUND.includes(file) && overCapacity(file));

const passed = results.filter((r) => r.ok && !r.skipped).length;
const skipped = results.filter((r) => r.skipped).length;
const failed = results.filter((r) => !r.ok && !excused(r.file));

console.log(
  `\n${passed} passed, ${failed.length} failed${skipped ? `, ${skipped} skipped` : ''}` +
    `${known.length + capacity.length ? `, ${known.length + capacity.length} known` : ''} (${results.length} files)`
);
// Say it explicitly. "FAIL" scrolled past above a "0 failed" summary reads as a
// contradiction, and CI logs are read by people, not only by the exit code.
if (known.length || capacity.length) {
  console.log(`\nKnown, pre-existing (NOT counted): ${[...known, ...capacity].map((r) => r.file).join(', ')}`);
}
if (failed.length) {
  console.log('\nFailures:');
  for (const f of failed) console.log(`  - ${f.file}`);
}
process.exit(failed.length ? 1 : 0);
