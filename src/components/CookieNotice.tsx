import { useState } from 'react';
import { Link } from 'react-router-dom';

// The cookie notice. Its wording follows the Privacy Policy's "Cookies and
// Tracking Technologies" section (the privacy-policy form template), so the
// two say the same thing; change both together. It informs rather than asks:
// once acknowledged it stays hidden in this browser. Bump NOTICE_VERSION when
// the wording changes, so everyone sees the new notice.
const STORAGE_KEY = 'cookie-notice-acknowledged';
const NOTICE_VERSION = '2';

function alreadyAcknowledged(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === NOTICE_VERSION;
  } catch {
    return false;
  }
}

export default function CookieNotice() {
  const [visible, setVisible] = useState(() => !alreadyAcknowledged());
  if (!visible) return null;

  function acknowledge() {
    try {
      window.localStorage.setItem(STORAGE_KEY, NOTICE_VERSION);
    } catch {
      // Storage blocked: hide it for this visit anyway.
    }
    setVisible(false);
  }

  return (
    <div
      role="region"
      aria-label="Cookie notice"
      className="fixed inset-x-0 bottom-0 z-50 border-t border-brand-gold bg-brand-black/95 px-4 py-4 text-sm text-white shadow-lg sm:px-6"
    >
      <div className="mx-auto flex max-w-5xl flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
        <p>
          This site uses cookies to enhance your experience and analyze usage. You can set your browser to refuse
          cookies, but this may affect site functionality.{' '}
          <Link to="/privacy-policy" className="text-brand-gold underline hover:opacity-80">
            Privacy Policy
          </Link>
        </p>
        <button
          type="button"
          onClick={acknowledge}
          className="shrink-0 self-start rounded bg-brand-gold px-4 py-2 font-display font-extrabold text-brand-black hover:opacity-90 sm:self-auto"
        >
          OK
        </button>
      </div>
    </div>
  );
}
