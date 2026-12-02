# Rate limiting: what changes on deploy

**Date:** 2026-12-02
**Affects:** `lib/rate-limit.ts`, `app/api/health/route.ts`

## Short version

Deploying this changes **nothing** on a box that has no Upstash configured.
It behaves exactly as before — per-instance memory — and `/api/health` says so.

The old switch `ENFORCE_REDIS_RATELIMIT` is no longer read. Remove it from the
environment; if it is still set, `/api/health` warns about it.

## Why this note exists

An earlier version of this change defaulted to **refusing traffic** when Redis
was absent in production. That would have been an outage: the deploy checklist
lists `UPSTASH_REDIS_REST_URL` as *"strongly advised"*, not required, so a box
without it is a supported configuration.

Caught before merge by checking the actual deploy docs rather than assuming.

## The three modes

| `RATE_LIMIT_MODE` | No Redis | Behaviour |
|---|---|---|
| unset | production | memory limiter, `/api/health` warns "does not hold across replicas" |
| `degraded` | production | same as unset — explicit spelling of the default |
| `strict` | production | **requests refused**, `/api/health` reports `BLOCKING` |

Redis configured is unaffected by all of this: it uses the atomic Lua limiter.

## Redis configured but unreachable

This used to fall through to an *unlimited* path. It now enforces a
proportional share of the budget on that instance (limit ÷ 5) and logs a
`[SECURITY]` line at most once a minute. Measured: limit 5 → 1 allowed,
19 denied, 64ms.

## Recommended deploy

1. Leave `RATE_LIMIT_MODE` unset (default). Nothing changes.
2. `curl /api/health` and look at `rateLimitBackend` and `rateLimitMode`.
3. If `rateLimitBackend` is `"memory"` and you want exact global limits,
   configure Upstash — then optionally set `RATE_LIMIT_MODE=strict`.

## Verified

| Scenario | Allowed / denied of 20 |
|---|---|
| dev, no Redis | 5 / 15 |
| production, no Redis, unset | 5 / 15 |
| production, no Redis, `strict` | 0 / 20 |
| production, Redis reachable | 5 / 15 |
| production, Redis unreachable | 1 / 19 |
