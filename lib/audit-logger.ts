import { SupabaseClient } from '@supabase/supabase-js';

/**
 * Admin action audit writer.
 *
 * WHY THIS WAS REWRITTEN (2026-12-01)
 *
 *   This used to insert into `kunity.audit_log`. That table DOES NOT EXIST on
 *   the live database, so every call returned an error which was logged and
 *   swallowed — meaning roughly a dozen admin actions (member approvals,
 *   product changes, SMS purchases, data exports) were silently NOT being
 *   recorded while the code looked like it was.
 *
 *   It now writes to `kunity.audit_events`, which is the table the money engine
 *   already uses via kunity._money_audit, so there is one audit trail rather
 *   than one real and one imaginary.
 *
 * FIELD MAPPING
 *
 *   audit_log column  ->  audit_events column
 *   -----------------     ---------------------
 *   admin_id          ->  actor_id          (nullable; see note)
 *   tenant_id         ->  organization_id
 *   action            ->  event_type
 *   entity_type       ->  entity_type
 *   entity_id         ->  entity_id
 *   old_data          ->  metadata.old_data
 *   new_data          ->  metadata.new_data
 *   ip_address        ->  ip_address
 *   user_agent        ->  user_agent
 *
 *   The old field names are preserved INSIDE metadata, so anything that reads
 *   `new_data.report` from an audit row still works.
 *
 *   action / adminId / oldData / newData are also copied into metadata
 *   unchanged. That is deliberate belt-and-braces: the export report and the
 *   entity type are recoverable even if a future change renames a column.
 *
 * ACTOR ATTRIBUTION
 *
 *   `kunity.profiles` is currently EMPTY on the live database, and
 *   audit_events.actor_id has a foreign key to it. Writing the admin's auth id
 *   would therefore fail with 23503 and lose the audit row entirely. The actor
 *   id is written ONLY when it exists in kunity.profiles; otherwise the row is
 *   still written with actor_id NULL and the id preserved in metadata.audit.admin_id.
 *   That means an audit row is never lost to a missing profile.
 *
 * This function never throws. An audit failure must not turn a successful
 * admin action into an error the caller sees.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * audit_events.ip_address is PostgreSQL `inet`, not text.
 *
 * PostgREST returns 22P02 for anything that does not parse, and this writer must
 * never lose the row (see "never throws" above), so junk was silently dropping
 * the audit record of a money-control change. Real proxies emit both shapes
 * that fail: `[2001:db8::1]:443` and `unknown, 10.0.0.1`. Normalise what can be
 * normalised, drop what cannot, and never pass a hostname to an `inet`.
 */
export function toInetOrNull(raw: string | null | undefined): string | null {
  const first = String(raw ?? '').split(',')[0].trim();
  if (!first) return null;
  // Bracketed IPv6, optional port.
  const bracketed = /^\[([0-9a-fA-F:.]+)\](?::\d+)?$/.exec(first);
  if (bracketed) return bracketed[1].includes(':') ? bracketed[1] : null;
  // IPv4, optional port.
  if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(first)) return first.split(':')[0];
  // Bare IPv6 (two or more colons), no port.
  if ((first.match(/:/g) || []).length >= 2 && /^[0-9a-fA-F:.]+$/.test(first)) return first;
  return null;
}

/** audit_events.entity_id is `uuid`. A non-uuid id would lose the whole row. */
export function toUuidOrNull(value: string | null | undefined): string | null {
  const v = String(value ?? '').trim();
  return UUID_RE.test(v) ? v : null;
}

export interface AuditParams {
  adminId: string;
  tenantId: string | null;
  action: string;
  entityType: string;
  entityId?: string;
  oldData?: unknown;
  newData?: unknown;
  ipAddress?: string;
  userAgent?: string;
}

export async function logAudit(supabaseAdmin: SupabaseClient, params: AuditParams) {
  try {
    // Resolve the actor to a real profile, or null. One small lookup, and only
    // once per audit write, which is a rate-limited admin action.
    let actorId: string | null = null;
    if (params.adminId) {
      const { data: profile } = await supabaseAdmin
        .schema('kunity')
        .from('profiles')
        .select('id')
        .eq('id', params.adminId)
        .maybeSingle();
      actorId = profile?.id ?? null;
    }

    const { error } = await supabaseAdmin
      .schema('kunity')
      .from('audit_events')
      .insert({
        organization_id: params.tenantId,
        actor_id: actorId,
        event_type: params.action,
        entity_type: params.entityType,
        entity_id: toUuidOrNull(params.entityId),
        description: `${params.action} on ${params.entityType}`,
        metadata: {
          // Old audit_log field names, kept so existing readers still work.
          old_data: params.oldData ?? null,
          new_data: params.newData ?? null,
          audit: {
            admin_id: params.adminId,
            action: params.action,
            tenant_id: params.tenantId,
            // True when the actor could not be resolved to a kunity.profiles row.
            actor_attribution_degraded: actorId === null,
          },
        },
        ip_address: toInetOrNull(params.ipAddress),
        user_agent: params.userAgent ?? null,
      });

    if (error) {
      console.error('Failed to write audit event:', error);
    }
  } catch (err) {
    console.error('Error in logAudit:', err);
  }
}
