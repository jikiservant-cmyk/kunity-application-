/**
 * Operational alerting must never be able to break the thing it is reporting on.
 *
 * A cron run that has already moved money must not fail because an alert
 * webhook is down, misconfigured, or slow. Every assertion below is about
 * raiseAlert/checkMoneyHealth returning normally when the world is broken.
 *
 * Run: node_modules/.bin/tsx test/ops-alerts-tests.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { raiseAlert, checkMoneyHealth } from '../lib/ops-alerts.ts';

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed++;
  console.log(`  ok - ${name}`);
};

const silence = () => {
  const origErr = console.error;
  const origWarn = console.warn;
  const lines = [];
  console.error = (...a) => lines.push(String(a[0]));
  console.warn = (...a) => lines.push(String(a[0]));
  return {
    lines,
    restore() {
      console.error = origErr;
      console.warn = origWarn;
    },
  };
};

// A local webhook sink so the happy path is exercised for real.
const received = [];
const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  received.push({ url: req.url, body: JSON.parse(raw || '{}'), ct: req.headers['content-type'] });
  if (req.url === '/slow') {
    await new Promise((r) => setTimeout(r, 8000));
    return res.end('late');
  }
  if (req.url === '/fail') {
    res.writeHead(500);
    return res.end('nope');
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end('{"ok":true}');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;

// The module requires https://. A local sink is http, so for the "sends" cases we
// assert on the REFUSAL, and use the https requirement itself as a safety check.
const prevHook = process.env.OPS_ALERT_WEBHOOK;

console.log('ops alerting');

await check('always writes a [ALERT] log line, even with no webhook configured', async () => {
  delete process.env.OPS_ALERT_WEBHOOK;
  const s = silence();
  try {
    const sent = await raiseAlert({ severity: 'critical', code: 'x', message: 'boom' });
    assert.equal(sent, false, 'no webhook configured means nothing was sent');
    assert.ok(s.lines.some((l) => l.includes('[ALERT] CRITICAL x: boom')), 'log line missing');
  } finally {
    s.restore();
  }
});

await check('a plain-http webhook is REFUSED rather than downgraded', async () => {
  process.env.OPS_ALERT_WEBHOOK = `http://127.0.0.1:${PORT}/hole`;
  const s = silence();
  try {
    const before = received.length;
    const sent = await raiseAlert({ severity: 'warning', code: 'y', message: 'http' });
    assert.equal(sent, false);
    assert.equal(received.length, before, 'refusing http means the request is never made');
    assert.ok(s.lines.some((l) => l.includes('not https')), 'the refusal must be visible');
  } finally {
    s.restore();
    delete process.env.OPS_ALERT_WEBHOOK;
  }
});

await check('an unreachable https webhook returns false instead of throwing', async () => {
  process.env.OPS_ALERT_WEBHOOK = 'https://127.0.0.1:1/nothing-here';
  const s = silence();
  try {
    const sent = await raiseAlert({ severity: 'critical', code: 'z', message: 'unreachable' });
    assert.equal(sent, false);
  } finally {
    s.restore();
    delete process.env.OPS_ALERT_WEBHOOK;
  }
});

await check('an empty webhook string is treated as "not configured"', async () => {
  process.env.OPS_ALERT_WEBHOOK = '   ';
  const s = silence();
  try {
    assert.equal(await raiseAlert({ severity: 'info', code: 'q', message: 'blank' }), false);
  } finally {
    s.restore();
    delete process.env.OPS_ALERT_WEBHOOK;
  }
});

// ---- checkMoneyHealth against a stub client -------------------------------
const stubDb = (rpcResult) => ({
  schema() {
    return this;
  },
  rpc() {
    if (rpcResult instanceof Error) throw rpcResult;
    return Promise.resolve(rpcResult);
  },
});

await check('health: a healthy queue raises nothing', async () => {
  const s = silence();
  try {
    const r = await checkMoneyHealth(
      stubDb({ data: { needs_review: 0, oldest_pending_age_seconds: null }, error: null })
    );
    assert.equal(r.needsReview, 0);
    assert.deepEqual(r.raised, []);
  } finally {
    s.restore();
  }
});

await check('health: needs_review > 0 raises a critical alert', async () => {
  const s = silence();
  try {
    const r = await checkMoneyHealth(
      stubDb({ data: { needs_review: 3, oldest_pending_age_seconds: 10 }, error: null })
    );
    assert.equal(r.needsReview, 3);
    assert.ok(r.raised.includes('payouts_need_review'));
    assert.ok(s.lines.some((l) => l.includes('CRITICAL payouts_need_review')));
  } finally {
    s.restore();
  }
});

await check('health: stale claims raise a critical alert with safe instructions', async () => {
  const s = silence();
  try {
    const r = await checkMoneyHealth(stubDb({ data: { needs_review: 1, stale_claimed: 1 }, error: null }));
    assert.equal(r.staleClaimed, 1);
    assert.ok(r.raised.includes('payouts_stale_claimed'));
    assert.ok(s.lines.some((l) => l.includes('CRITICAL payouts_stale_claimed') && l.includes('Do not resend or reverse')));
  } finally { s.restore(); }
});

await check('health: an old pending payout raises a warning', async () => {
  const s = silence();
  try {
    const r = await checkMoneyHealth(
      stubDb({ data: { needs_review: 0, oldest_pending_age_seconds: 3600 }, error: null })
    );
    assert.ok(r.raised.includes('payouts_pending_too_long'));
  } finally {
    s.restore();
  }
});

await check('health: a healthy-but-stale queue does not double-alert', async () => {
  const s = silence();
  try {
    const r = await checkMoneyHealth(
      stubDb({ data: { needs_review: 0, oldest_pending_age_seconds: 5 }, error: null })
    );
    assert.deepEqual(r.raised, []);
  } finally {
    s.restore();
  }
});

await check('health: a JSON string from the RPC is parsed', async () => {
  const s = silence();
  try {
    const r = await checkMoneyHealth(
      stubDb({ data: JSON.stringify({ needs_review: 1, oldest_pending_age_seconds: null }), error: null })
    );
    assert.equal(r.needsReview, 1);
  } finally {
    s.restore();
  }
});

await check('health: an RPC error returns rather than throws, and alerts', async () => {
  const s = silence();
  try {
    const r = await checkMoneyHealth(stubDb({ data: null, error: { message: 'boom' } }));
    assert.equal(r.needsReview, 0);
    assert.ok(r.raised.includes('payout_health_unavailable'));
  } finally {
    s.restore();
  }
});

await check('health: a throwing client returns rather than throws', async () => {
  const s = silence();
  try {
    const r = await checkMoneyHealth(stubDb(new Error('network down')));
    assert.ok(r.raised.includes('payout_health_unavailable'));
  } finally {
    s.restore();
  }
});

server.close();
if (prevHook !== undefined) process.env.OPS_ALERT_WEBHOOK = prevHook;
else delete process.env.OPS_ALERT_WEBHOOK;

console.log(`\n${passed} checks passed`);
