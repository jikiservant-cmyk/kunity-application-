// PostgREST shim over PGlite, for end-to-end testing of the loan form.
//
// This is NOT a stub that returns canned JSON. It translates the REST calls the
// real routes make into SQL and executes them against a real PostgreSQL
// (PGlite), with the project's real migrations applied. So an HTTP request from
// the Next server genuinely writes and reads rows.
//
// Scope is deliberately narrow: only the endpoints the loan-form chain touches.
// Anything else returns 404 with a loud message rather than silently pretending
// to work, so a missing translation is visible instead of quietly passing.

import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { URL } from 'node:url';

const ORG_A = 'aaaaaaaa-0000-4000-8000-0000000000a1'; // configured SACCO
const ORG_B = 'bbbbbbbb-0000-4000-8000-0000000000b2'; // unconfigured SACCO
const MEMBER_A = '11111111-1111-4111-8111-1111111111a1';
const MEMBER_B = '11111111-1111-4111-8111-1111111111b2';
const ADMIN_A = '22222222-2222-4222-8222-2222222222a1';
const PRODUCT_A = '33333333-3333-4333-8333-3333333333a1';

const TOKENS = {
  'member-a-token': { id: MEMBER_A, email: 'a@member.test', aud: 'authenticated', role: 'authenticated' },
  'member-b-token': { id: MEMBER_B, email: 'b@member.test', aud: 'authenticated', role: 'authenticated' },
  'admin-a-token': { id: ADMIN_A, email: 'admin@a.test', aud: 'authenticated', role: 'authenticated' },
};

const db = new PGlite();
export const log = [];

// ---------------------------------------------------------------------------
// Schema: the base fixture + the real migrations under test.
// ---------------------------------------------------------------------------
async function buildSchema() {
  await db.exec(`
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, raw_user_meta_data jsonb DEFAULT '{}'::jsonb, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    -- The production auth.uid() reads request.jwt.claim.sub. Here it is set per
    -- request below; because the app always calls with the service-role key the
    -- value is NULL, which is exactly the live service-role path.
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; CREATE ROLE supabase_auth_admin;
  `);

  await db.exec(readFileSync('test/financial-base-schema.sql', 'utf8'));

  // Tables the money engine and admin auth need that the base fixture omits.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS kunity.audit_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid, actor_id uuid,
      event_type text, entity_type text, entity_id uuid, description text, metadata jsonb,
      ip_address inet, user_agent text, created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS kunity.money_idempotency_keys (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL,
      member_id uuid, action text NOT NULL, idempotency_key text NOT NULL, result jsonb,
      created_at timestamptz DEFAULT now(),
      UNIQUE (organization_id, member_id, action, idempotency_key));
    -- The base fixture already created admin_profiles without the migration-51
    -- columns; add them the way migration 51 does on a live database.
    ALTER TABLE public.admin_profiles
      ADD COLUMN IF NOT EXISTS is_active boolean DEFAULT true,
      ADD COLUMN IF NOT EXISTS invited_by uuid,
      ADD COLUMN IF NOT EXISTS invited_at timestamptz,
      ADD COLUMN IF NOT EXISTS password_initialized_at timestamptz;
  `);

  // The REAL production caller guard (live pack file 32) plus its helper. Using
  // the real one matters: its Case 4 is "no end-user identity -> allow", which
  // is precisely the service-role path every route takes.
  await db.exec(readFileSync('supabase/migrations/live-2026-11-30/32_money_rpc_caller_guard.sql', 'utf8'));
  await db.exec(readFileSync('supabase/migrations/live-2026-11-30/20_require_loan_product_term.sql', 'utf8'));

  // Finance primitives the apply RPC calls. Faithful to their documented
  // contract (claim returns a replay, complete stores the result, audit inserts).
  await db.exec(`
    CREATE OR REPLACE FUNCTION kunity._money_claim_idempotency(p_org uuid,p_member uuid,p_action text,p_key text)
    RETURNS jsonb LANGUAGE plpgsql AS $$
    DECLARE v jsonb;
    BEGIN
      SELECT result INTO v FROM kunity.money_idempotency_keys
        WHERE organization_id=p_org AND member_id=p_member AND action=p_action AND idempotency_key=p_key;
      IF FOUND THEN RETURN v; END IF;
      INSERT INTO kunity.money_idempotency_keys(organization_id,member_id,action,idempotency_key)
        VALUES(p_org,p_member,p_action,p_key);
      RETURN NULL;
    END $$;
    CREATE OR REPLACE FUNCTION kunity._money_complete_idempotency(p_org uuid,p_action text,p_key text,p_result jsonb)
    RETURNS void LANGUAGE plpgsql AS $$
    BEGIN UPDATE kunity.money_idempotency_keys SET result=p_result
      WHERE organization_id=p_org AND action=p_action AND idempotency_key=p_key; END $$;
    CREATE OR REPLACE FUNCTION kunity._money_audit(p_org uuid,p_actor uuid,p_event text,p_etype text,p_eid uuid,
      p_desc text,p_meta jsonb,p_ip inet DEFAULT NULL,p_ua text DEFAULT NULL)
    RETURNS void LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO kunity.audit_events(organization_id,actor_id,event_type,entity_type,entity_id,description,metadata)
      VALUES(p_org,p_actor,p_event,p_etype,p_eid,p_desc,p_meta); END $$;
  `);

  // The migrations under test.
  await db.exec(readFileSync('supabase/migrations/52_loan_status_rejected.sql', 'utf8'));
  await db.exec(readFileSync('supabase/migrations/53_loan_application_form_fields.sql', 'utf8'));
  await db.exec(readFileSync('supabase/migrations/54_loan_apply_form_fields.sql', 'utf8'));

  // Fixtures: two SACCOs, one configured form each way, one admin, one product.
  await db.exec(`
    INSERT INTO kunity.organizations (id,name,code,is_active) VALUES
      ('${ORG_A}','Sacco Alpha','SAC-A',true),
      ('${ORG_B}','Sacco Bravo','SAC-B',true);
    INSERT INTO kunity.members (id,organization_id,member_number,first_name,last_name,status,phone) VALUES
      ('${MEMBER_A}','${ORG_A}','M-A1','Alpha','Member','active','0771000001'),
      ('${MEMBER_B}','${ORG_B}','M-B1','Bravo','Member','active','0771000002');
    INSERT INTO kunity.loan_products (id,organization_id,name,interest_rate,min_principal,max_principal,term_months,is_active) VALUES
      ('${PRODUCT_A}','${ORG_A}','Standard',10,1000,5000000,12,true);
    INSERT INTO public.admin_profiles (id,email,role,tenant_id,is_active) VALUES
      ('${ADMIN_A}','admin@a.test','sacco_admin','${ORG_A}',true);
  `);
}

// ---------------------------------------------------------------------------
// Query-string -> SQL. Only the operators these routes actually use.
// ---------------------------------------------------------------------------
function parseFilters(url) {
  const where = [];
  const params = [];
  let select = '*';
  let order = '';
  let limit = '';
  let onConflict = '';

  for (const [k, v] of url.searchParams.entries()) {
    if (k === 'select') { select = v; continue; }
    if (k === 'order') {
      const [col, dir] = v.split('.');
      order = ` ORDER BY ${quoteIdent(col)} ${dir === 'desc' ? 'DESC' : 'ASC'}`;
      continue;
    }
    if (k === 'limit') { limit = ` LIMIT ${parseInt(v, 10)}`; continue; }
    if (k === 'on_conflict') { onConflict = v; continue; }
    // supabase-js adds `columns` when upserting an array of rows; it only names
    // the payload's columns, so it carries no filtering meaning here.
    if (k === 'columns' || k === 'select') continue;
    if (v.startsWith('eq.')) { where.push(`${quoteIdent(k)} = ?`); params.push(coerce(v.slice(3))); }
    else if (v.startsWith('is.')) { where.push(`${quoteIdent(k)} IS ${v.slice(3).toUpperCase()}`); }
    else if (v.startsWith('gt.')) { where.push(`${quoteIdent(k)} > ?`); params.push(coerce(v.slice(3))); }
    else if (v.startsWith('in.')) {
      const items = v.slice(3).replace(/^\(|\)$/g, '').split(',');
      where.push(`${quoteIdent(k)} IN (${items.map(() => '?').join(',')})`);
      params.push(...items.map((x) => coerce(x.replace(/^"|"$/g, ''))));
    }
    else throw new Error(`unsupported filter ${k}=${v}`);
  }
  return { where, params, select, order, limit, onConflict };
}

const quoteIdent = (s) => '"' + String(s).replace(/"/g, '""') + '"';
/**
 * PGlite (like Postgres) numbers its parameters; this shim builds SQL with `?`
 * because that keeps the filter code readable, so renumber here. Positional and
 * safe because no literal `?` can reach this point: every value travels as a
 * bound parameter, never interpolated.
 */
function numbered(sql) {
  let n = 0;
  return sql.replace(/\?/g, () => `$${++n}`);
}
function coerce(raw) {
  const v = String(raw);
  if (v === 'null') return null;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return v;
}
function projectRow(row, select) {
  if (!select || select === '*') return row;
  const out = {};
  for (const part of select.split(',')) {
    const name = part.trim().split(':').pop();
    out[name] = row[name];
  }
  return out;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
export async function startShim(port = 0) {
  await buildSchema();

  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://local');
    const send = (status, body, extraHeaders = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };

    const schema = req.headers['accept-profile'] || req.headers['content-profile'] || 'public';
    log.push({ method: req.method, path: url.pathname, schema, query: url.search });

    try {
      // ---- auth ----
      if (url.pathname === '/auth/v1/user') {
        const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        const user = TOKENS[token];
        if (!user) return send(401, { message: 'invalid token' });
        return send(200, user);
      }

      // ---- RPC ----
      if (url.pathname.startsWith('/rest/v1/rpc/')) {
        const fn = url.pathname.split('/').pop();
        const args = raw ? JSON.parse(raw) : {};
        const names = Object.keys(args);
        const placeholders = names.map((_, i) => `$${i + 1}`).join(',');
        const sql = `SELECT kunity.${quoteIdent(fn)}(${placeholders}) AS result`;
        try {
          const r = await db.query(sql, names.map((n) => args[n]));
          return send(200, r.rows[0]?.result ?? null);
        } catch (e) {
          // PostgREST surfaces a raised exception as the SQLSTATE + message.
          return send(400, { code: e.code || 'P0001', message: e.message, details: null, hint: null });
        }
      }

      // ---- tables ----
      const table = url.pathname.replace('/rest/v1/', '');
      const fq = `${quoteIdent(schema)}.${quoteIdent(table)}`;
      const wantsObject = String(req.headers.accept || '').includes('vnd.pgrst.object+json');

      if (req.method === 'GET') {
        const { where, params, select, order, limit } = parseFilters(url);
        const sql = `SELECT * FROM ${fq}${where.length ? ' WHERE ' + where.join(' AND ') : ''}${order}${limit}`;
        const r = await db.query(numbered(sql), params);
        const rows = r.rows.map((row) => projectRow(row, select));
        if (wantsObject) {
          if (rows.length === 0) return send(406, { code: 'PGRST116', message: 'no rows', details: `0 rows` });
          return send(200, rows[0]);
        }
        return send(200, rows);
      }

      if (req.method === 'POST') {
        const body = raw ? JSON.parse(raw) : {};
        const rows = Array.isArray(body) ? body : [body];
        if (!rows.length) return send(201, []);

        const cols = Object.keys(rows[0]);
        const { onConflict } = parseFilters(url);
        const params = [];
        const valueGroups = rows.map((row) => {
          const ph = cols.map((c) => { params.push(row[c] ?? null); return `$${params.length}`; });
          return `(${ph.join(',')})`;
        });

        let conflictSql = '';
        if (onConflict) {
          const target = onConflict.split(',').map((c) => quoteIdent(c.trim())).join(',');
          const sets = cols.filter((c) => !onConflict.split(',').map((x) => x.trim()).includes(c))
            .map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`).join(', ');
          conflictSql = ` ON CONFLICT (${target}) DO UPDATE SET ${sets}`;
        }

        const sql = `INSERT INTO ${fq} (${cols.map(quoteIdent).join(',')}) VALUES ${valueGroups.join(',')}${conflictSql} RETURNING *`;
        try {
          const r = await db.query(numbered(sql), params);
          if (wantsObject) return send(201, r.rows[0]);
          return send(201, r.rows);
        } catch (e) {
          return send(409, { code: e.code || '23514', message: e.message, details: null, hint: null });
        }
      }

      return send(404, { message: `shim: unsupported ${req.method} ${url.pathname}` });
    } catch (e) {
      return send(500, { message: `shim error: ${e.message}` });
    }
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    db,
    close: () => new Promise((resolve) => server.close(resolve)),
    ids: { ORG_A, ORG_B, MEMBER_A, MEMBER_B, ADMIN_A, PRODUCT_A },
    tokens: TOKENS,
  };
}
