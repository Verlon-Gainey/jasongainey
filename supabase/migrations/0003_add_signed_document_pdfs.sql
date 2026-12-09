-- Permanent, exact-copy-as-signed storage for waiver/consent documents.
--
-- Previously form_submissions only stored structured fields (name, email,
-- signature image, timestamp) plus a reference to which form TYPE was
-- signed — it never captured the actual legal TEXT that was on screen at
-- signing time. If that text is ever edited later, there'd be no way to
-- reconstruct exactly what a given person agreed to. This migration adds
-- a reference to a real rendered PDF — legal text + rider info + signature
-- composited into one archival document — generated at submission time by
-- the submit-form Edge Function and never regenerated afterward.

-- Private bucket: signed legal documents are not public. Access is only
-- via short-lived signed URLs generated server-side (service role) — see
-- get-form-pdf function.
insert into storage.buckets (id, name, public)
values ('signed-documents', 'signed-documents', false)
on conflict (id) do nothing;

alter table form_submissions
  add column pdf_storage_path text;

comment on column form_submissions.pdf_storage_path is
  'Path within the signed-documents storage bucket to the permanent, '
  'exact-copy-as-signed PDF for this submission. Generated once at '
  'submission time by submit-form and never regenerated, so it remains an '
  'accurate record even if the legal text is edited later.';

-- No public storage.objects policies — the service role (used by all Edge
-- Functions) bypasses RLS entirely, and that's the only thing that should
-- ever read or write into this bucket.
