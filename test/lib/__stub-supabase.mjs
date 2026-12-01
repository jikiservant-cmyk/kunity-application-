// Stand-in for @supabase/supabase-js used only by the e2e webhook test.
// The route constructs a client and calls .schema()/.from()/.rpc(); the test
// records those calls and answers them from its own handlers.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// The fake client lives in the test; this module just needs to expose the same
// seam. Node caches modules per-URL, so the test installs its client on
// globalThis before importing the route.
export function createClient() {
  if (!globalThis.__FAKE_SUPABASE_CLIENT__) {
    throw new Error('test did not install __FAKE_SUPABASE_CLIENT__ before importing the route');
  }
  return globalThis.__FAKE_SUPABASE_CLIENT__;
}

export default { createClient };
