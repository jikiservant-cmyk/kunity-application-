// The hook body for test/lib/ts-resolve.mjs. Node resolves `./types` inside a
// .ts file to `./types.ts` (or `./types/index.ts`), exactly like TypeScript.

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL ?? '';
  const fromTs = parent.endsWith('.ts') || parent.endsWith('.tsx');

  // Only rewrite relative specifiers reached from TypeScript, and only when the
  // specifier has no extension of its own.
  if (fromTs && (specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[cm]?[jt]sx?$/.test(specifier)) {
    const base = new URL(specifier, parent);
    for (const candidate of [`${base.href}.ts`, `${base.href}.tsx`, `${base.href}/index.ts`]) {
      try {
        if (existsSync(fileURLToPath(candidate))) {
          // No explicit `format`: Node must still apply its TypeScript
          // type-stripping, which declaring 'module' would bypass.
          return { url: candidate, shortCircuit: true };
        }
      } catch {
        // existence check failed; fall through to the default resolver
      }
    }
  }

  return nextResolve(specifier, context);
}
