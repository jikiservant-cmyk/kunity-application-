// Per-SACCO loan application form policy.
//
// Pure functions: no I/O, no Supabase import. Used by
//   app/api/admin/loan-form/route.ts   (an admin saves the policy)
//   app/api/member/loan-form/route.ts  (a member reads it to render the form)
//   app/api/member/transactions/route.ts (server-side enforcement)
// and asserted directly in test/loan-form-policy-tests.mjs.
//
// WHY THIS FILE EXISTS
//
//   Every SACCO asked for the same loan form fields in a different order, with
//   different ones mandatory. The columns are fixed and nullable on purpose
//   (see docs/reports/PER_SACCO_CONFIGURABILITY_2026-12-10.md); what varies per
//   SACCO is only WHICH of them are asked for, and which are mandatory.
//
// THE THREE STATES, AND WHAT THEY MEAN
//
//   required — must be present and non-empty, or the application is refused
//   optional — accepted when present, ignored when absent
//   hidden   — never asked for, and silently IGNORED if a client sends it
//
//   'hidden' deliberately IGNORES rather than rejects. If an admin hides a
//   field while an older client still sends it, rejecting would break that
//   member's loan application. Ignoring cannot fail, and writes nothing.
//
// BACKWARD COMPATIBILITY IS THE DEFAULT
//
//   LOAN_FORM_DEFAULTS reproduces the form exactly as it exists today: product
//   and amount, nothing else. A SACCO that never touches this setting sees no
//   change at all. New fields are opt-in, one click away in the admin console.

/** The org_settings key. Must match what the SQL/admin route read. */
export const LOAN_FORM_POLICY_KEY = 'form.loan.fields';

/** The closed set of states. Never free text — a typo would silently widen the form. */
export const LOAN_FIELD_STATES = ['required', 'optional', 'hidden'] as const;
export type LoanFieldState = (typeof LOAN_FIELD_STATES)[number];

export interface ValidationOk<T> { ok: true; value: T }
export interface ValidationErr { ok: false; error: string }
export type Validation<T> = ValidationOk<T> | ValidationErr;

const fail = (error: string): ValidationErr => ({ ok: false, error });

/**
 * The configurable fields.
 *
 * `key` is the wire name the member client sends and the server reads. It is
 * NOT a database column name: guarantors and collateral are arrays that fan out
 * into child tables, and `declaration` is acknowledged, not stored as a column.
 */
export const LOAN_FORM_FIELDS = {
  purpose: {
    key: 'purpose',
    label: 'Purpose of the loan',
    hint: 'Why the member needs the money.',
  },
  source_of_repayment: {
    key: 'source_of_repayment',
    label: 'Source of repayment',
    hint: 'How the member expects to repay.',
  },
  guarantors: {
    key: 'guarantors',
    label: 'Guarantors',
    hint: 'One or two people who guarantee the loan.',
  },
  collateral: {
    key: 'collateral',
    label: 'Collateral / loan security',
    hint: 'What the SACCO holds if the loan is not repaid.',
  },
  declaration: {
    key: 'declaration',
    label: 'Applicant declaration',
    hint: 'A tick confirming the information is true and the terms are accepted.',
  },
} as const;

export type LoanFormFieldKey = (typeof LOAN_FORM_FIELDS)[keyof typeof LOAN_FORM_FIELDS]['key'];

/** Ordered list, used by the admin UI and by deterministic serialisation. */
export const LOAN_FORM_FIELD_ORDER: LoanFormFieldKey[] = [
  'purpose',
  'source_of_repayment',
  'guarantors',
  'collateral',
  'declaration',
];

export interface LoanFormPolicy {
  purpose: LoanFieldState;
  source_of_repayment: LoanFieldState;
  guarantors: LoanFieldState;
  collateral: LoanFieldState;
  declaration: LoanFieldState;
  /** How many guarantors the form asks for. Only meaningful when guarantors !== 'hidden'. */
  guarantorCount: 1 | 2;
}

/**
 * Today's form, exactly: the member picks a product and an amount.
 *
 * Changing any of these to anything but 'hidden' changes what an existing SACCO's
 * members are asked, which is not this change's business. Presets in the admin
 * console opt in explicitly.
 */
export const LOAN_FORM_DEFAULTS: Readonly<LoanFormPolicy> = Object.freeze({
  purpose: 'hidden',
  source_of_repayment: 'hidden',
  guarantors: 'hidden',
  collateral: 'hidden',
  declaration: 'hidden',
  guarantorCount: 2,
});

/** Named starting points offered in the admin console. Each is a full policy. */
export const LOAN_FORM_PRESETS: Record<string, { label: string; hint: string; policy: LoanFormPolicy }> = {
  minimal: {
    label: 'Minimal (current)',
    hint: 'Product and amount only. What every SACCO has today.',
    policy: { ...LOAN_FORM_DEFAULTS },
  },
  standard: {
    label: 'Standard',
    hint: 'Purpose and source of repayment required, one guarantor, declaration ticked.',
    policy: {
      purpose: 'required',
      source_of_repayment: 'required',
      guarantors: 'required',
      collateral: 'hidden',
      declaration: 'required',
      guarantorCount: 1,
    },
  },
  full: {
    label: 'Full (paper form)',
    hint: 'Everything the K-Unity paper loan form asks: purpose, repayment source, two guarantors, collateral, declaration.',
    policy: {
      purpose: 'required',
      source_of_repayment: 'required',
      guarantors: 'required',
      collateral: 'required',
      declaration: 'required',
      guarantorCount: 2,
    },
  },
  collateral_based: {
    label: 'Collateral-based',
    hint: 'Purpose and collateral required, no guarantors. For larger secured lending.',
    policy: {
      purpose: 'required',
      source_of_repayment: 'optional',
      guarantors: 'hidden',
      collateral: 'required',
      declaration: 'required',
      guarantorCount: 2,
    },
  },
};

const isState = (value: unknown): value is LoanFieldState =>
  typeof value === 'string' && (LOAN_FIELD_STATES as readonly string[]).includes(value);

/**
 * Parse a stored policy.
 *
 * Never throws, never partially applies, and never widens the form beyond the
 * defaults: an unknown key is dropped, an invalid state falls back to that
 * field's default, and a non-object falls back to the whole default policy.
 * This runs on every member form load, so it must not be able to fail.
 */
export function parseLoanFormPolicy(raw: unknown): LoanFormPolicy {
  const base: LoanFormPolicy = { ...LOAN_FORM_DEFAULTS };

  let source: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return base;
    try {
      source = JSON.parse(trimmed);
    } catch {
      return base;
    }
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) return base;

  const obj = source as Record<string, unknown>;

  for (const field of LOAN_FORM_FIELD_ORDER) {
    const candidate = obj[field];
    if (isState(candidate)) base[field] = candidate;
  }

  // guarantorCount is a narrowing constraint, not a widening one: anything other
  // than an explicit 1 or '1' stays at the default of 2.
  const count = obj.guarantorCount;
  if (count === 1 || count === '1') base.guarantorCount = 1;
  else if (count === 2 || count === '2') base.guarantorCount = 2;

  return base;
}

/** Serialise for storage in kunity.org_settings.value. Stable key order. */
export function serializeLoanFormPolicy(policy: LoanFormPolicy): string {
  const ordered: Record<string, unknown> = {};
  for (const field of LOAN_FORM_FIELD_ORDER) ordered[field] = policy[field];
  ordered.guarantorCount = policy.guarantorCount;
  return JSON.stringify(ordered);
}

/**
 * Validate a policy submitted by an admin console.
 *
 * Stricter than parseLoanFormPolicy: this is a deliberate human action, so an
 * invalid value is an error the admin can fix, not something to silently
 * normalise. Only the closed set of states and an integer 1–2 are accepted.
 */
export function validateLoanFormPolicyInput(input: unknown): Validation<LoanFormPolicy> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return fail('The form settings must be an object.');
  }
  const obj = input as Record<string, unknown>;

  const policy: LoanFormPolicy = { ...LOAN_FORM_DEFAULTS };

  for (const field of LOAN_FORM_FIELD_ORDER) {
    if (obj[field] === undefined) continue; // omitted means "leave at default"
    if (!isState(obj[field])) {
      return fail(
        `${LOAN_FORM_FIELDS[field as keyof typeof LOAN_FORM_FIELDS].label} must be one of ` +
        `${LOAN_FIELD_STATES.join(', ')}.`
      );
    }
    policy[field] = obj[field] as LoanFieldState;
  }

  if (obj.guarantorCount !== undefined) {
    const n = obj.guarantorCount;
    if (n === 1 || n === '1') policy.guarantorCount = 1;
    else if (n === 2 || n === '2') policy.guarantorCount = 2;
    else return fail('Guarantor count must be 1 or 2.');
  }

  // A guarded invariant: the form cannot ask for a guarantor count while hiding
  // guarantors. The console does not offer this, but a hand-crafted request could.
  if (policy.guarantors === 'hidden' && obj.guarantorCount !== undefined) {
    policy.guarantorCount = LOAN_FORM_DEFAULTS.guarantorCount;
  }

  return { ok: true, value: policy };
}

/** True when the policy asks for nothing beyond product + amount. */
export function isMinimalPolicy(policy: LoanFormPolicy): boolean {
  return LOAN_FORM_FIELD_ORDER.every((field) => policy[field] === 'hidden');
}

// ---------------------------------------------------------------------------
// Server-side enforcement
// ---------------------------------------------------------------------------

export interface GuarantorInput {
  full_name: string;
  membership_number: string | null;
  national_id: string | null;
  phone: string | null;
}

export interface CollateralInput {
  collateral_type: string;
  description: string;
  estimated_value: number | null;
  owner_name: string | null;
  location: string | null;
}

export interface LoanFormSubmission {
  purpose: string | null;
  source_of_repayment: string | null;
  guarantors: GuarantorInput[];
  collateral: CollateralInput | null;
  declarationAccepted: boolean;
}

export interface LoanFormClean {
  ok: true;
  value: LoanFormSubmission;
}
export interface LoanFormInvalid {
  ok: false;
  error: string;
}
export type LoanFormCheck = LoanFormClean | LoanFormInvalid;

const MAX_TEXT = 500;

function text(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const t = input.trim().replace(/\s+/g, ' ');
  if (t === '') return null;
  return t.length > MAX_TEXT ? t.slice(0, MAX_TEXT) : t;
}

function phoneOrNull(input: unknown): string | null {
  const t = text(input);
  if (!t) return null;
  // Same shape the rest of the app accepts for a Ugandan mobile number.
  const digits = t.replace(/[\s-]/g, '');
  return /^(\+?256|0)7\d{8}$/.test(digits) ? digits : null;
}

function moneyOrNull(input: unknown): number | null {
  if (input === null || input === undefined || input === '') return null;
  const n = typeof input === 'number' ? input : Number(String(input).trim());
  if (!Number.isFinite(n) || n < 0 || n >= 1e15) return null;
  return Math.round(n * 100) / 100;
}

/**
 * Turn a raw client body into a submission the database can store, applying the
 * SACCO's policy.
 *
 * This is the ONLY place that decides whether a required field is missing or
 * whether a hidden field is ignored. It is called from the server route with the
 * policy read from the member's own organization — never with a policy the
 * client supplied — so a crafted request cannot relax its own form.
 */
// ---------------------------------------------------------------------------
// DECISION: what happens when the policy cannot be read
//
//   The route proceeds under LOAN_FORM_DEFAULTS and logs the failure. This is
//   fail-OPEN, and it was not the first design. An earlier version assumed every
//   field was required (fail-closed) — but that takes loan applications offline
//   for EVERY SACCO whenever org_settings is unreachable, to prevent a paperwork
//   gap that an approving officer would catch anyway.
//
//   The reasoning, in one line: these fields are documentation, not
//   authorization. They do not gate money; membership, product limits, the
//   one-open-loan rule and idempotency are all enforced inside the RPC, which
//   fails independently of this read. So an unreadable policy must not be
//   allowed to block the loan itself.
//
//   The cost is bounded and visible: at worst an application reaches the queue
//   without its guarantor or collateral attached, flagged in the logs, and the
//   officer declines it. A configured policy is still enforced in full whenever
//   it can be read.
// ---------------------------------------------------------------------------

export function applyLoanFormPolicy(
  body: Record<string, unknown>,
  policy: LoanFormPolicy
): LoanFormCheck {
  // ---- purpose -----------------------------------------------------------
  let purpose: string | null = null;
  if (policy.purpose !== 'hidden') {
    purpose = text(body.purpose);
    if (!purpose && policy.purpose === 'required') {
      return { ok: false, error: `${LOAN_FORM_FIELDS.purpose.label} is required by your SACCO.` };
    }
  }

  // ---- source of repayment ----------------------------------------------
  let sourceOfRepayment: string | null = null;
  if (policy.source_of_repayment !== 'hidden') {
    sourceOfRepayment = text(body.source_of_repayment);
    if (!sourceOfRepayment && policy.source_of_repayment === 'required') {
      return { ok: false, error: `${LOAN_FORM_FIELDS.source_of_repayment.label} is required by your SACCO.` };
    }
  }

  // ---- guarantors --------------------------------------------------------
  const guarantors: GuarantorInput[] = [];
  let guarantorCountError: string | null = null;
  if (policy.guarantors !== 'hidden') {
    const rawList = Array.isArray(body.guarantors) ? body.guarantors : [];
    const wanted = policy.guarantors === 'required' ? policy.guarantorCount : rawList.length;

    for (let i = 0; i < Math.min(rawList.length, 2); i += 1) {
      const raw = rawList[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const g = raw as Record<string, unknown>;
      const fullName = text(g.full_name);
      // A guarantor row with no name is an empty slot, not a guarantor.
      if (!fullName) continue;
      guarantors.push({
        full_name: fullName,
        membership_number: text(g.membership_number),
        national_id: text(g.national_id),
        phone: phoneOrNull(g.phone),
      });
    }

    if (policy.guarantors === 'required' && guarantors.length < wanted) {
      guarantorCountError =
        `Your SACCO requires ${wanted} guarantor${wanted === 1 ? '' : 's'}. ` +
        `${guarantors.length} provided.`;
    }
  }
  if (guarantorCountError) return { ok: false, error: guarantorCountError };

  // ---- collateral --------------------------------------------------------
  let collateral: CollateralInput | null = null;
  if (policy.collateral !== 'hidden') {
    const raw = body.collateral;
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;

    const type = obj ? text(obj.collateral_type) : null;
    const description = obj ? text(obj.description) : null;
    const hasAny = Boolean(type || description || (obj && obj.estimated_value !== undefined));

    if (hasAny) {
      collateral = {
        collateral_type: type ?? 'unspecified',
        description: description ?? '',
        estimated_value: obj ? moneyOrNull(obj.estimated_value) : null,
        owner_name: obj ? text(obj.owner_name) : null,
        location: obj ? text(obj.location) : null,
      };
    }

    if (policy.collateral === 'required') {
      if (!collateral || !collateral.collateral_type || collateral.description === '') {
        return {
          ok: false,
          error: `${LOAN_FORM_FIELDS.collateral.label} is required by your SACCO: give the type and a short description.`,
        };
      }
    }
  }

  // ---- declaration -------------------------------------------------------
  let declarationAccepted = false;
  if (policy.declaration !== 'hidden') {
    declarationAccepted = body.declaration === true || body.declaration === 'true';
    if (!declarationAccepted && policy.declaration === 'required') {
      return {
        ok: false,
        error: 'You must confirm the applicant declaration before submitting.',
      };
    }
  }

  return {
    ok: true,
    value: {
      purpose,
      source_of_repayment: sourceOfRepayment,
      guarantors,
      collateral,
      declarationAccepted,
    },
  };
}

/**
 * Which fields the member app must render. Deliberately returns only the
 * non-hidden ones: the browser has no business knowing what it is not asking,
 * and a shorter payload keeps the form honest about its own size.
 */
export function visibleLoanFields(policy: LoanFormPolicy): {
  purpose: boolean;
  sourceOfRepayment: boolean;
  guarantors: boolean;
  guarantorCount: 1 | 2;
  collateral: boolean;
  declaration: boolean;
} {
  return {
    purpose: policy.purpose !== 'hidden',
    sourceOfRepayment: policy.source_of_repayment !== 'hidden',
    guarantors: policy.guarantors !== 'hidden',
    guarantorCount: policy.guarantorCount,
    collateral: policy.collateral !== 'hidden',
    declaration: policy.declaration !== 'hidden',
  };
}
