import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { callAdmin } from '../lib/adminApi';

// Where Intuit sends the browser back after someone approves (or declines)
// connecting QuickBooks. The redirect URI registered on the Intuit app points
// here. The code is exchanged by manage-quickbooks, which also checks the
// state was issued to this same user for an organization they manage.
export default function QuickBooksConnect() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [error, setError] = useState<string>();
  const started = useRef(false);

  useEffect(() => {
    // The code works once; React's development double-run must not spend it.
    if (started.current) return;
    started.current = true;

    if (params.get('error')) {
      setError(params.get('error') === 'access_denied' ? 'QuickBooks wasn\'t connected: access was declined.' : `QuickBooks said: ${params.get('error')}`);
      return;
    }
    callAdmin<{ company_name: string | null }>('manage-quickbooks', {
      action: 'connect',
      code: params.get('code'),
      realm_id: params.get('realmId'),
      state: params.get('state'),
    })
      .then(({ company_name }) =>
        navigate('/quickbooks', {
          replace: true,
          state: { flash: `Connected to ${company_name ?? 'QuickBooks'}. Choose where sales go, and save, to start sending them.` },
        }),
      )
      .catch((e) => setError((e as Error).message));
  }, [params, navigate]);

  return (
    <div className="max-w-3xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-4">QuickBooks</h1>
      {error ? (
        <>
          <p className="text-sm text-red-400 mb-4" role="alert">
            {error}
          </p>
          <Link className="underline hover:text-brand-gold text-sm" to="/quickbooks">
            Back to QuickBooks
          </Link>
        </>
      ) : (
        <p className="text-sm text-gray-400">Connecting to QuickBooks…</p>
      )}
    </div>
  );
}
