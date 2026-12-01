// Minimal stand-in for Supabase's REST surface, used by the HTTP-level test.
//
// It records every request so the test can assert on the exact RPC arguments a
// REAL running Kunity server sends. That is the point: an in-process stub proves
// nothing about Next's bundling, its request handling, or route resolution. This
// exercises the compiled server over a real socket.
import { createServer } from 'node:http';

export function startMockSupabase(port = 4599) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body });
      res.setHeader('content-type', 'application/json');
      if (req.url.includes('/rpc/process_najiki_webhook')) {
        return res.end(
          JSON.stringify({
            success: true,
            message: 'Success recorded. Journal entries created.',
            payment_request_id: 'pr-1',
          })
        );
      }
      if (req.url.includes('/rpc/settle_payout_from_notification')) {
        return res.end(JSON.stringify({ success: true, status: 'sent' }));
      }
      if (req.url.includes('/rpc/')) return res.end(JSON.stringify({ success: true }));
      return res.end(JSON.stringify([]));
    });
  });
  return new Promise((resolve) => {
    server.listen(port, '0.0.0.0', () => resolve({ server, requests, port }));
  });
}
