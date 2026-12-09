import { Link } from 'react-router-dom';

// An address with no page. For the home page (home), the site simply has no
// pages yet: a new installation, whose admin makes them at /setup.
export default function NotFound({ home = false }: { home?: boolean }) {
  return (
    <div className="max-w-3xl mx-auto px-6 py-16">
      {home ? (
        <>
          <h1 className="text-2xl font-semibold mb-2">This site is being set up</h1>
          <p className="text-sm text-gray-400">
            Its pages aren't ready yet. If you're setting it up,{' '}
            <Link to="/setup" className="text-brand-gold hover:underline">
              start here
            </Link>
            .
          </p>
        </>
      ) : (
        <>
          <h1 className="text-2xl font-semibold mb-2">Page not found</h1>
          <p className="text-sm text-gray-400">
            There's no page at this address.{' '}
            <Link to="/" className="text-brand-gold hover:underline">
              Go to the home page
            </Link>
            .
          </p>
        </>
      )}
    </div>
  );
}
