/**
 * Narrow an unknown thrown value to a message, for logging or for a form.
 *
 * WHY THIS EXISTS
 *
 *   `catch (err: any)` is the most common `any` in this codebase (24 in the
 *   member page alone). It exists for one reason: reading `.message` off a
 *   thrown value requires a cast, and casting is quicker than narrowing.
 *
 *   The cost is real: a `catch (err: any)` also accepts `err.whatever`, so a
 *   typo or a wrong assumption about an error's shape compiles and fails at
 *   runtime - exactly where error handling can least afford it.
 *
 *   `unknown` is what TypeScript already gives a catch binding, and narrowing
 *   it is three lines. This helper is those three lines, in one place.
 */
export function errorMessage(err: unknown, fallback = 'Something went wrong.'): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  // Supabase and some SDKs throw plain objects with a string `message`.
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const m = (err as { message?: unknown }).message;
    if (typeof m === 'string' && m) return m;
  }
  return fallback;
}
