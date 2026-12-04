import { Redis } from '@upstash/redis';
import { LRUCache } from 'lru-cache';

// ---------------------------------------------------------------------------
// Rate limiting
//
// Two backends: Upstash Redis (authoritative, shared across instances) and an
// in-memory LRU (per-instance fallback).
//
// THE BUG THIS FILE USED TO HAVE
//
//   The limiter was only "usable" when Redis was configured. Without it, the
//   code fell through to two switches that BOTH had to be on:
//
//       NODE_ENV === 'production' && ENFORCE_REDIS_RATELIMIT === 'true'
//
//   Otherwise it silently used per-instance memory. `/api/health` even warned
//   about it, which means the degradation was known and accepted.
//
//   Worse: if the Redis *credentials* were set but the server was unreachable
//   or errored, the catch block logged and fell through to the same memory
//   path. So an attacker who could induce Redis errors (or an outage) removed
//   the rate limit entirely — quietly.
//
//   And because `apiLimiter.check()` THROWS on denial, a limiter that fails
//   OPEN is invisible: callers see no error, so traffic just flows.
//
// WHAT IT DOES NOW
//
//   Redis configured  -> atomic INCR + EXPIRE in one Lua script.
//   Redis absent      -> the Supabase/Postgres fixed-window counter (shared
//                        by every app instance) is used instead.
//   Both configured and failing -> production refuses by default. An operator
//                        may explicitly choose a per-instance memory fallback
//                        with RATE_LIMIT_MODE=degraded (or the legacy
//                        ALLOW_MEMORY_RATE_LIMIT=true), and /api/health says
//                        so loudly.
//
//   A rate limiter that silently stops limiting is worse than one that
//   returns 429, because nobody finds out until it is abused.
// ---------------------------------------------------------------------------

const memoryCache = new LRUCache<string, number>({ max: 500 });

let redis: Redis | null = null;
if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
  try {
    redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL,
      token: process.env.UPSTASH_REDIS_REST_TOKEN,
      // The SDK defaults to 5 attempts with exponential backoff (~86s of
      // stalls against a black-holed host). A limiter sits in front of EVERY
      // request, so retrying is not free: it converts a Redis blip into a
      // latency outage. One retry, then fall back to the local limiter.
      retry: {
        retries: 1,
        backoff: (retryCount: number) => Math.min(retryCount * 100, 200),
      },
      // Fail fast rather than hold the request open.
      signal: () => AbortSignal.timeout(2_000),
    });
  } catch (err) {
    console.warn('[RateLimit] Failed to initialize Upstash Redis. Falling back to memory limiter.', err);
  }
}

const supabaseUrl = () =>
  process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
const supabaseServiceKey = () => process.env.SUPABASE_SERVICE_ROLE_KEY || '';

export type RateLimitBackend = 'upstash' | 'supabase' | 'memory';

/** Which shared backend is configured. Memory is the last-resort fallback. */
export function configuredRateLimitBackend(): RateLimitBackend {
  if (redis) return 'upstash';
  if (supabaseUrl() && supabaseServiceKey()) return 'supabase';
  return 'memory';
}

/** True when counters are shared across app instances. Reported by /health. */
export const isDistributedRateLimitActive = (): boolean =>
  configuredRateLimitBackend() !== 'memory';

/**
 * Production now defaults to fail-closed. The Supabase counter means a shared
 * backend is available without extra infrastructure, so silently accepting a
 * per-instance limit is no longer the safe default.
 *
 * Explicit escape hatches for an operator who accepts the availability trade:
 *   RATE_LIMIT_MODE=degraded
 *   ALLOW_MEMORY_RATE_LIMIT=true   (legacy spelling)
 */
export function memoryFallbackAllowed(): boolean {
  if (process.env.NODE_ENV !== 'production') return true;
  if (process.env.RATE_LIMIT_MODE === 'degraded') return true;
  if (process.env.ALLOW_MEMORY_RATE_LIMIT === 'true') return true;
  return false;
}

// Limiters are keyed by caller-supplied identifiers (member ids, API keys,
// phone numbers). An unauthenticated flood of distinct ids used to grow this
// map without bound, which is a memory-exhaustion denial of service on the
// whole app. Oldest entries are evicted once the cap is reached.
const UNKNOWN_IDENTIFIER_CAP = 2_000;

// One EVAL, so window creation and increment cannot be split apart.
// ARGV[1] = effective limit, ARGV[2] = TTL seconds.
// Returns {1} allowed, {0} denied.
const INCR_WITH_TTL = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
end
if current <= tonumber(ARGV[1]) then
  return 1
end
return 0
`;

// When Redis is configured but unreachable we still have to limit. Each
// instance then enforces a proportional share of the global budget, so that
// the total across N instances is roughly the configured limit rather than
// N times it. A single instance can only see its own share, so this is
// approximate — but approximate is the point: before, it was disabled.
const ASSUMED_INSTANCE_COUNT = 5;

// Alerts are logged at most once a minute; a broken Redis must not turn into
// a log flood that itself becomes the outage.
let lastDegradedAlert = 0;
function alertDegraded(reason: string): void {
  const now = Date.now();
  if (now - lastDegradedAlert < 60_000) return;
  lastDegradedAlert = now;
  console.error(
    `[SECURITY] Rate limiting fell back to per-instance memory: ${reason}. ` +
      'Global limits are no longer exact. Check Upstash connectivity.'
  );
}

/**
 * Shared fixed-window counter in Postgres (migration 50). Returns null when
 * the backend is not configured or the call failed; the caller decides whether
 * to fail closed or use the explicitly-allowed local fallback.
 */
async function supabaseLimit(
  bucketKey: string,
  effectiveLimit: number,
  windowSeconds: number
): Promise<boolean | null> {
  const url = supabaseUrl();
  const serviceKey = supabaseServiceKey();
  if (!url || !serviceKey) return null;

  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/rest/v1/rpc/consume_rate_limit`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        'Content-Profile': 'kunity',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        p_bucket_key: bucketKey.slice(0, 512),
        p_limit: effectiveLimit,
        p_window_seconds: windowSeconds,
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) throw new Error(`Supabase rate-limit RPC returned ${res.status}`);
    const allowed = await res.json();
    if (typeof allowed !== 'boolean') throw new Error('Supabase rate-limit RPC returned a non-boolean');
    return allowed;
  } catch (e) {
    alertDegraded(e instanceof Error ? e.message : String(e));
    return null;
  }
}

function localLimit(
  key: string,
  effectiveLimit: number,
  windowSeconds: number
): { success: boolean } {
  if (memoryCache.size >= UNKNOWN_IDENTIFIER_CAP && !memoryCache.has(key)) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
  const tokenCount = memoryCache.get(key) || 0;
  if (tokenCount >= effectiveLimit) {
    return { success: false };
  }
  memoryCache.set(key, tokenCount + 1, { ttl: windowSeconds * 1000 });
  return { success: true };
}

const createLimiter = (prefix: string, limit: number, windowSeconds: number = 60) => {
  return {
    // SECURITY: `limitOverride` lets callers tighten the limit per call-site.
    // Previously the limit passed to `.check()` was silently ignored, so routes
    // believed they were enforcing stricter limits than they actually were.
    // The override is capped at the constructor default so a call-site can
    // never LOOSEN the limiter below its designed ceiling.
    limit: async (identifier: string, limitOverride?: number): Promise<{ success: boolean }> => {
      const effectiveLimit = Math.min(limitOverride ?? limit, limit);

      if (redis) {
        try {
          const windowSlot = Math.floor(Date.now() / (windowSeconds * 1000));
          const key = `rl:${prefix}:${identifier}:${windowSlot}`;
          const allowed = await redis.eval<[number, number], number>(
            INCR_WITH_TTL,
            [key],
            [effectiveLimit, windowSeconds * 2]
          );
          return { success: Number(allowed) === 1 };
        } catch (e) {
          alertDegraded(e instanceof Error ? e.message : String(e));
          // Fall through to the shared Postgres counter, then local policy.
        }
      }

      const shared = await supabaseLimit(`rl:${prefix}:${identifier}`, effectiveLimit, windowSeconds);
      if (shared !== null) return { success: shared };

      if (!memoryFallbackAllowed()) {
        console.error(
          '[SECURITY] Refusing request: no shared rate limiter is reachable. ' +
          'Configure Upstash/Supabase or explicitly set RATE_LIMIT_MODE=degraded.'
        );
        return { success: false };
      }

      if (process.env.NODE_ENV !== 'production') {
        // Local development and tests: one process is the whole deployment.
        return localLimit(`${prefix}:${identifier}`, effectiveLimit, windowSeconds);
      }

      if (configuredRateLimitBackend() === 'memory') {
        // Explicitly accepted single-instance production mode.
        return localLimit(`${prefix}:${identifier}`, effectiveLimit, windowSeconds);
      }

      // Production degraded mode with a shared backend configured but
      // unreachable: enforce this instance's proportional share.
      const share = Math.max(1, Math.ceil(effectiveLimit / ASSUMED_INSTANCE_COUNT));
      return localLimit(`${prefix}:${identifier}`, share, windowSeconds);
    }
  };
};

// 1. Core API Limiter
const _apiLimiter = createLimiter('api', 100, 60);
export const apiLimiter = {
  check: async (limit: number, token: string) => {
    const { success } = await _apiLimiter.limit(token, limit);
    if (!success) throw new Error('Rate limit exceeded');
  }
};

// 2. Profile Update Limiter
const _profileUpdateLimiter = createLimiter('profile', 20, 60);
export const profileUpdateLimiter = {
  check: async (limit: number, token: string) => {
    const { success } = await _profileUpdateLimiter.limit(token, limit);
    if (!success) throw new Error('Too many profile update requests. Please wait a moment before trying again.');
  }
};

// 3. Member Action Limiter
const _memberActionLimiter = createLimiter('member', 30, 60);
export const memberActionLimiter = {
  check: async (limit: number, token: string) => {
    const { success } = await _memberActionLimiter.limit(token, limit);
    if (!success) throw new Error('Rate limit exceeded');
  }
};

// 4. Loan Action Limiter
const _loanActionLimiter = createLimiter('loan', 30, 60);
export const loanActionLimiter = {
  check: async (limit: number, token: string) => {
    const { success } = await _loanActionLimiter.limit(token, limit);
    if (!success) throw new Error('Rate limit exceeded for admin loan operations');
  }
};

// 5. Payment Intent Limiter
const _paymentIntentLimiter = createLimiter('payment_intent', 15, 60);
export const paymentIntentLimiter = {
  check: async (limit: number, token: string) => {
    const { success } = await _paymentIntentLimiter.limit(token, limit);
    if (!success) throw new Error('Too many payment requests. Please wait a minute before retrying.');
  }
};

// 6. SMS Send Limiter
const _smsSendLimiter = createLimiter('sms_send', 50, 60);
export const smsSendLimiter = {
  check: async (limit: number, token: string) => {
    const { success } = await _smsSendLimiter.limit(token, limit);
    if (!success) throw new Error('Rate limit exceeded');
  }
};

// 8. Registration Limiter (per client IP, creating NEW member profiles)
const _registrationLimiter = createLimiter('register', 5, 3600);
export const registrationLimiter = {
  check: async (limit: number, key: string) => {
    const { success } = await _registrationLimiter.limit(key, limit);
    if (!success) throw new Error('Too many registration attempts from this network. Please try again later.');
  }
};

// 8b. Registration-permit issuance. A permit is single-use, but a member may
// need a fresh one after a typo/expired link, so allow a small hourly budget
// per network while still bounding database/email abuse.
const _registrationPermitLimiter = createLimiter('registration_permit', 10, 3600);
export const registrationPermitLimiter = {
  check: async (limit: number, key: string) => {
    const { success } = await _registrationPermitLimiter.limit(key, limit);
    if (!success) throw new Error('Too many registration attempts from this network.');
  }
};

// 7. Messaging Limiter
const _messagingLimiter = createLimiter('messaging', 30, 60);
export const messagingLimiter = {
  check: async (limit: number, token: string) => {
    const { success } = await _messagingLimiter.limit(token, limit);
    if (!success) throw new Error('Rate limit exceeded');
  }
};

// 9. Data Export Limiter (admin book downloads — full-ledger CSVs are heavy)
const _exportLimiter = createLimiter('export', 10, 60);
export const exportLimiter = {
  check: async (limit: number, token: string) => {
    const { success } = await _exportLimiter.limit(token, limit);
    if (!success) throw new Error('Too many export requests. Please wait a minute before downloading again.');
  }
};
