/**
 * Session-cookie agreement between the browser client and the middleware.
 *
 * WHY THIS EXISTS
 *
 *   /member showed "Your session has expired" to members who were genuinely
 *   signed in, and signing out and in again did not help.
 *
 *   The cause was an attribute disagreement. lib/supabase-middleware.ts wrote
 *   every sb-* cookie with `Partitioned`, while lib/supabase.ts (the browser
 *   client) did not. A partitioned cookie lives in a per-top-level-site jar that
 *   `document.cookie` CANNOT read. So:
 *
 *     * the middleware (server, reads request cookies) saw a valid session and
 *       let the request through;
 *     * the browser client saw nothing, so getSession() returned null;
 *     * the dashboard reported an expired session — forever, because each new
 *       sign-in wrote the same unreadable copy.
 *
 *   These checks are static: they read the two source files and assert the
 *   writers cannot diverge again. That is deliberate — this failure cannot be
 *   reproduced in a unit test without a real browser, but its CAUSE is a
 *   one-line difference in source, which is worth pinning.
 *
 * Run: node test/session-cookie-parity-tests.mjs
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

let passed = 0;
let failed = 0;
const record = (name, ok, detail = '') => {
  if (ok) {
    passed++;
    console.log(`  ✅ PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  ❌ FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

const middleware = read('lib/supabase-middleware.ts');
const browser = read('lib/supabase.ts');

console.log('\n== 1. The middleware must not write partitioned session cookies ==');

// A partitioned cookie is invisible to document.cookie. Only the documented
// wipe path is allowed to mention it.
const setCallBlocks = middleware.split('supabaseResponse.cookies.set');
record('the middleware has exactly one sb-* cookie setter', setCallBlocks.length === 2,
  `${setCallBlocks.length - 1} setter(s)`);

// Scope to the setAll() writer callback ONLY. The logout/wipe path further down
// deliberately uses Partitioned (to expire an old duplicate), so a whole-file
// slice would report that as a violation.
const setAllStart = middleware.indexOf('setAll(cookiesToSet)');
const setAllEnd = middleware.indexOf('await supabase.auth.getUser()');
const setAllBlock = setAllStart >= 0 && setAllEnd > setAllStart
  ? middleware.slice(setAllStart, setAllEnd)
  : '';

// Strip comments first: the fix documents WHY it does not set partitioned, and a
// naive regex matches the explanation. Test the code, not the prose.
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const setterSection = stripComments(setAllBlock);
record('that setter does NOT set partitioned', !/partitioned\s*[:=]\s*true/.test(setterSection),
  /partitioned\s*[:=]\s*true/.test(setterSection) ? 'still sets partitioned' : 'clean');

// The options object handed to that setter must not carry partitioned either.
const optsBlock = /const cookieOpts: any = \{([\s\S]*?)\};/.exec(setterSection)?.[1] ?? '';
record('its cookie options do not carry partitioned', !/partitioned/.test(stripComments(optsBlock)),
  optsBlock.includes('partitioned') ? 'cookieOpts.partitioned present' : 'absent');

console.log('\n== 2. The two writers must agree on sameSite/secure ==');
// CSRF regression: production cookies must not be ambient on cross-site POSTs.
// `Lax` still sends cookies on top-level GET navigation (the join-link flow),
// while the route-level token/origin checks protect state-changing requests.
const mwSameSite = /sameSite:\s*'lax'/.test(middleware);
const brSameSite = /sameSite:\s*'lax'/.test(browser);
const noSameSiteNone = !/sameSite:\s*'none'/.test(middleware) && !/sameSite:\s*'none'/.test(browser);
record('middleware sameSite matches the browser client', mwSameSite && brSameSite && noSameSiteNone,
  `middleware=${mwSameSite} browser=${brSameSite} noNone=${noSameSiteNone}`);

const mwSecure = /secure:\s*!isLocalhost/.test(middleware);
const brSecure = /secure:\s*!isLocalhost/.test(browser);
record('middleware secure matches the browser client', mwSecure && brSecure,
  `middleware=${mwSecure} browser=${brSecure}`);

record('both use the same 30-day session life',
  /60 \* 60 \* 24 \* 30/.test(middleware) && /60 \* 60 \* 24 \* 30/.test(browser));

record('the browser client never sets partitioned either', !/partitioned/.test(browser));

console.log('\n== 3. An already-stuck member can recover ==');

// Expiring a partitioned cookie requires the Partitioned attribute, so the wipe
// path MUST still send it once — otherwise old copies survive every logout.
const wipeSection = middleware.split('NextResponse.redirect')[1] ?? '';
record('the logout/wipe path still clears a partitioned duplicate',
  /partitioned:\s*true/.test(wipeSection));

record('the member dashboard retries the session before declaring it expired',
  /refreshSession\(\)[\s\S]{0,200}getSession\(\)/.test(read('app/member/page.tsx')));

console.log('\n== 4. No component relies on Tailwind animate-* classes ==');
// Tailwind 4 is present but these were never generated, so spinners did not
// spin and the waiting screen looked frozen.
for (const f of ['app/admin/AdminConsole.tsx', 'app/member/page.tsx']) {
  const src = read(f);
  const leftovers = (src.match(/className="[^"]*animate-(spin|bounce|pulse)/g) || []);
  record(`${f} has no unresolvable animate-* class`, leftovers.length === 0,
    leftovers.join(', '));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
