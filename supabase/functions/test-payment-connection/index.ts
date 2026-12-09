// test-payment-connection
//
// Admin-only. Backs "Test connection" on the Payment Methods page.
//
// POST { organization_id, payment_type, environment, values }
//   values — the form's {field: value} for that environment (per-environment
//   and shared fields together). A blank secret uses the saved one.
//
// Checks the values against the payment type's rules, then makes one
// read-only call to the provider (_shared/paymentConnectionTests.ts). The
// result is recorded with a fingerprint of the exact values tested;
// save_organization_payments only turns on a type or environment, or accepts
// changed values in use, after a passing test of those same values.
//
// Responds { passed, message, tested_at }. Secrets are never logged or
// returned.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { getActorProfile } from '../_shared/audit.ts';
import { hasConnectionTest, PaymentEnvironment, runConnectionTest } from '../_shared/paymentConnectionTests.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const ENVIRONMENT_LABELS: Record<string, string> = { sandbox: 'Sandbox', production: 'Production' };

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const auth = await getAuthContext(req, supabase);
  if (auth.role !== 'admin') return jsonError('Admin access required', 403);

  const body = await req.json();
  const organizationId = String(body.organization_id ?? '');
  const paymentType = String(body.payment_type ?? '');
  const environment = body.environment ? String(body.environment) : null;
  const typed = body.values && typeof body.values === 'object' ? body.values : {};

  const { data: type } = await supabase
    .from('payment_types')
    .select('name, environments')
    .eq('key', paymentType)
    .maybeSingle();
  if (!type) return jsonError('Unknown payment type', 400);
  const label = `${type.name}${environment ? ` ${ENVIRONMENT_LABELS[environment] ?? environment}` : ''}`;

  const { data: values, error: valuesError } = await supabase.rpc('effective_payment_values', {
    p_organization_id: organizationId,
    p_payment_type: paymentType,
    p_environment: environment,
    p_typed: typed,
  });
  if (valuesError) return jsonError(valuesError.message, 400);

  const respond = async (passed: boolean, message: string) => {
    const actor = await getActorProfile(supabase, auth.userId);
    const { data: testedAt, error } = await supabase.rpc('record_payment_connection_test', {
      p_organization_id: organizationId,
      p_payment_type: paymentType,
      p_environment: environment,
      p_values: values,
      p_passed: passed,
      p_message: message,
      p_tested_by: auth.userId,
      p_tested_by_name: actor.name,
    });
    if (error) return jsonError(error.message, 500);
    return jsonSuccess({ passed, message, tested_at: testedAt });
  };

  const [{ data: problem }, { data: missing }] = await Promise.all([
    supabase.rpc('payment_value_format_problem', { p_payment_type: paymentType, p_environment: environment, p_values: values }),
    supabase.rpc('payment_missing_fields', { p_payment_type: paymentType, p_values: values }),
  ]);
  if (problem) return jsonSuccess({ passed: false, message: problem, tested_at: null });
  if (missing) return jsonSuccess({ passed: false, message: `${label} needs ${missing} before it can be tested.`, tested_at: null });
  if (!hasConnectionTest(paymentType)) {
    return jsonSuccess({
      passed: false,
      message: `There's no connection test for ${type.name} yet, so it can't be turned on.`,
      tested_at: null,
    });
  }

  const result = await runConnectionTest(paymentType, values, environment as PaymentEnvironment);
  return respond(result.passed, result.message);
});
