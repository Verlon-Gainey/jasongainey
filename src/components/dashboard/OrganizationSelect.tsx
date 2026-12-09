import { useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';

// The organization an org admin page is working on, kept in the URL (?org=).
// Site admins with more than one organization get a picker; an org admin
// coach manages only their own, so nothing is shown.
export function useSelectedOrganization(organizations: { id: string }[] | undefined) {
  const [params, setParams] = useSearchParams();
  const requested = params.get('org');
  const selected = organizations?.find((o) => o.id === requested)?.id ?? organizations?.[0]?.id ?? '';

  useEffect(() => {
    if (organizations && requested && !organizations.some((o) => o.id === requested)) {
      setParams({}, { replace: true });
    }
  }, [organizations, requested, setParams]);

  const select = (id: string) => setParams(id ? { org: id } : {}, { replace: true });
  return [selected, select] as const;
}

export default function OrganizationSelect({
  organizations,
  value,
  onChange,
}: {
  organizations: { id: string; name: string }[];
  value: string;
  onChange: (id: string) => void;
}) {
  if (organizations.length <= 1) {
    return organizations[0] ? <p className="text-sm text-gray-400 mb-4">{organizations[0].name}</p> : null;
  }
  return (
    <label className="text-sm flex flex-wrap items-center gap-2 mb-4">
      <span className="text-gray-400">Organization</span>
      <select className="border rounded px-3 py-2 max-w-full" value={value} onChange={(e) => onChange(e.target.value)}>
        {organizations.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    </label>
  );
}
