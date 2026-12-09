// How a booked session's lesson is named wherever it's shown: the lesson,
// then its bike type in parentheses — "Private Lesson (E-MTB)" — since the
// lesson's name alone no longer says which bike it's on. No bike type, just
// the lesson. Mirrors supabase/functions/_shared/lessonLabel.ts.
export function lessonLabel(serviceName: string, bikeTypeName?: string | null): string {
  const bike = (bikeTypeName ?? '').trim();
  return bike ? `${serviceName} (${bike})` : serviceName;
}
