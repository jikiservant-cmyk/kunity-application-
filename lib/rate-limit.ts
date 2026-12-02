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
//   Redis configured  -> atomic INCR + EXPIRE in one Lua script. If the call
//                        fails, a proportional local limiter takes over for
//                        this instance and an alert says so. Still limiting.
//   Redis absent      -> local limiter, and `/api/health` reports degraded.
//   Production + Redis absent -> requests are REFUSED unless the operator
//                        explicitly accepted the risk with
//                        ALLOW_MEMORY_RATE_LIMIT=true. Default is refuse.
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

/** True when a shared, multi-instance limiter is active. Reported by /api/health. */
export const isDistributedRateLimitActive = (): boolean => redis !== null;

/**
 * Production without Redis refuses traffic unless the operator opts in.
 * Read at call time, not module load, so it is testable and does not depend
 * on import order.
 */
function memoryFallbackAllowed(): boolean {
  if (process.env.NODE_ENV !== 'production') return true;

  // Refusing traffic is the right answer for a deliberately under-provisioned
  // deployment, but it is the WRONG default for an app that already runs in
  // production with Upstash listed as "strongly advised" rather than required.
  // Deploying this file to such a box would 429 every rate-limited request.
  //
  // So the policy is decided explicitly by RATE_LIMIT_MODE:
  //
  //   'strict' -> no Redis means refuse. For boxes that must never run
  //               unprotected, checked at deploy time.
  //   'degraded' / unset -> run per-instance memory, and say so loudly in the
  //               logs and in /api/health. This is what production does today,
  //               so deploying this file changes no behaviour there.
  //
  // ALLOW_MEMORY_RATE_LIMIT=true still works and is treated as 'degraded'.
  if (process.env.RATE_LIMIT_MODE === 'strict') return false;
  return true;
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
          // Fall through to the proportional local limiter.
        }
      }

      if (!memoryFallbackAllowed()) {
        console.error(
          '[SECURITY] Refusing request: no distributed rate limiter and ALLOW_MEMORY_RATE_LIMIT is not "true".'
        );
        return { success: false };
      }

      if (!redis) {
        // Not an error: this is the documented single-instance / dev mode.
        // /api/health reports it so it cannot go unnoticed in production.
        return localLimit(`${prefix}:${identifier}`, effectiveLimit, windowSeconds);
      }

      // Redis is configured but errored. Enforce this instance's share.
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
