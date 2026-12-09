import type { CartDetails } from '../lib/bookingDetails';

// Shown on the Cart and Checkout pages. A session on a bike type restricted
// at its location: still booked and paid for now, but the coach approves it
// before it is accepted, and gets in touch with the options for completing it.
export default function RestrictedNotice({ details }: { details: CartDetails | undefined }) {
  const restricted = [
    ...new Map(
      (details?.sessions ?? [])
        .map((s) => s.restricted)
        .filter((r): r is NonNullable<typeof r> => !!r)
        .map((r) => [`${r.bikeType}|${r.location}`, r]),
    ).values(),
  ];
  if (restricted.length === 0) return null;
  return (
    <div className="my-4 rounded border border-amber-400 bg-amber-400/10 p-4 text-sm" role="note">
      <p className="font-bold mb-1">Bike type restricted</p>
      {restricted.map((r) => (
        <p key={`${r.bikeType}|${r.location}`}>
          {r.bikeType} is restricted at {r.location}.
        </p>
      ))}
      <p className="mt-1">
        Your coach will reach out to you with available options for completing the lesson. This lesson needs
        your coach's approval before the booking is accepted.
      </p>
    </div>
  );
}
