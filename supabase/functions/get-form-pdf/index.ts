// get-form-pdf
//
// Admin-only retrieval of a permanent signed-document PDF (see migration
// 0003 and submit-form). Returns a short-lived signed URL rather than the
// file directly, since the storage bucket is private — these are signed
// legal documents containing PII, not something to expose via a
// permanent public link.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const auth = await getAuthContext(req, supabase);
  if (auth.role !== 'admin') return jsonError('Admin access required', 403);

  const url = new URL(req.url);
  const submissionId = url.searchParams.get('submission_id');
  if (!submissionId) return jsonError('submission_id is required', 400);

  const { data: submission, error } = await supabase
    .from('form_submissions')
    .select('pdf_storage_path')
    .eq('id', submissionId)
    .single();
  if (error || !submission) return jsonError('Submission not found', 404);
  if (!submission.pdf_storage_path) {
    return jsonError('No PDF is stored for this submission (generation may have failed)', 404);
  }

  const { data: signedUrl, error: signError } = await supabase.storage
    .from('signed-documents')
    .createSignedUrl(submission.pdf_storage_path, 60 * 10); // 10 minutes
  if (signError || !signedUrl) return jsonError(signError?.message ?? 'Failed to sign URL', 500);

  return jsonSuccess({ url: signedUrl.signedUrl });
});
