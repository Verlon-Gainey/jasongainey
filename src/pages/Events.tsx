import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '../lib/supabaseClient';

interface EventRow {
  id: string;
  name: string;
  starts_at: string;
  // An external event is hosted by someone else: there is no price to show
  // and no slot to sell, so both are null and host_name carries the answer
  // to "whose event is this?".
  kind: 'internal' | 'external';
  price_cents: number | null;
  status: string;
  host_name: string | null;
}

export default function Events() {
  const [events, setEvents] = useState<EventRow[]>([]);

  useEffect(() => {
    supabase
      .from('events')
      .select('id, name, starts_at, kind, price_cents, status, host_name')
      .order('starts_at')
      .then(({ data }) => setEvents(data ?? []));
  }, []);

  return (
    <div className="max-w-2xl mx-auto px-6 py-16">
      <h1 className="text-2xl font-semibold mb-6">Events</h1>
      <div className="grid gap-3">
        {events.map((e) => (
          <Link key={e.id} to={`/events/${e.id}`} className="border rounded p-4 block">
            <div className="font-medium">{e.name}</div>
            <div className="text-sm text-gray-500">
              {new Date(e.starts_at).toLocaleDateString()}
              {e.kind === 'external'
                ? ` · Hosted by ${e.host_name}`
                : ` · $${((e.price_cents ?? 0) / 100).toFixed(2)}`}
              {e.status === 'sold_out' && ' · Sold Out'}
            </div>
          </Link>
        ))}
        {events.length === 0 && <p className="text-gray-500">No upcoming events.</p>}
      </div>
    </div>
  );
}
