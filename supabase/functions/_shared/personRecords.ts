// A person who provides for several organizations has a provider record in
// each, sharing a person_id (migration 20261205140616). They can only be in
// one place at a time, so their bookings under every record block their time.
// deno-lint-ignore no-explicit-any
export async function personRecordIds(supabase: any, providerId: string): Promise<string[]> {
  const { data: me } = await supabase.from('providers').select('person_id').eq('id', providerId).maybeSingle();
  if (!me) return [providerId];
  const { data } = await supabase.from('providers').select('id').eq('person_id', me.person_id);
  const ids = (data ?? []).map((r: { id: string }) => r.id);
  return ids.length ? ids : [providerId];
}
