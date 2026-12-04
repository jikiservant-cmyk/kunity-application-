import { randomUUID } from 'crypto';
import { NextResponse } from 'next/server';

/**
 * Log the real failure server-side; return a stable, non-enumerating message
 * plus a correlation id the caller can quote to support.
 */
export function internalApiError(
  scope: string,
  error: unknown,
  extraHeaders: HeadersInit = {},
  status = 500,
  publicMessage = 'Internal server error'
): NextResponse {
  const correlationId = randomUUID();
  const detail = error instanceof Error ? error.stack || error.message : String(error);
  console.error(`[${scope}] ${correlationId}: ${detail}`);
  const headers = new Headers(extraHeaders);
  headers.set('Cache-Control', 'no-store');
  return NextResponse.json(
    { error: publicMessage, correlationId },
    { status, headers }
  );
}