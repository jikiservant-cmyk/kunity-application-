// Node ESM resolve hook: let a test import a `.ts` module whose own imports are
// written the way Next.js/TypeScript want them (extensionless).
//
// WHY THIS IS NEEDED
//
// The app's source uses extensionless relative imports (`./types`, `./sms`),
// which is correct for both `tsc` with moduleResolution "bundler" and webpack.
// Node's own ESM resolver requires a real filename, so importing such a module
// directly from a `.mjs` test fails with ERR_MODULE_NOT_FOUND as soon as the
// chain crosses one of those internal imports.
//
// Rather than contort the application source to satisfy the test runner (which
// would mean shipping `.ts` extensions the bundler does not need), the tests
// register this hook and Node resolves the extension the way TypeScript does.
//
// Usage:
//   node --import ./test/lib/ts-resolve.mjs test/payout-dispatcher-tests.mjs

import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register(new URL('./ts-resolve-hooks.mjs', import.meta.url));
