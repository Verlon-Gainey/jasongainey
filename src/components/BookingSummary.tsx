import { ReactNode } from 'react';
import { CartDetails, describeAppointment, formatMoney, lessonTitle } from '../lib/bookingDetails';

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <p>
      <span className="font-bold">{label}:</span> {children}
    </p>
  );
}

interface Props {
  details?: CartDetails;
  // Smaller heading, for use inside the checkout order box.
  compact?: boolean;
}

// What's in the cart: the lesson or package, then every session being booked
// now with its date, time, location and coach. A package also lists what's
// left to schedule later. A service that isn't scheduled shows how many and
// who does it.
export default function BookingSummary({ details, compact }: Props) {
  if (!details) return null;
  const Title = compact ? 'h3' : 'h2';
  const many = details.sessions.length > 1;

  return (
    <div className="space-y-3">
      <Title className={`${compact ? 'text-lg' : 'text-xl'} text-brand-gold`}>{details.title}</Title>
      {details.packageDescription && (
        <p className="text-sm text-brand-cream-muted whitespace-pre-line">{details.packageDescription}</p>
      )}

      {details.purchase && (
        <div className="space-y-1">
          <DetailRow label="Quantity">
            {details.purchase.quantity}
            {details.purchase.unitCents !== undefined && details.purchase.quantity > 1 && (
              <span className="text-brand-cream-muted"> × {formatMoney(details.purchase.unitCents)}</span>
            )}
          </DetailRow>
          <DetailRow label={details.purchase.providerLabel}>
            {details.purchase.providerName}
            {details.purchase.organizationName && (
              <span className="text-brand-cream-muted"> · {details.purchase.organizationName}</span>
            )}
          </DetailRow>
        </div>
      )}

      {details.sessions.map((session, index) => {
        const appointment = session.starts_at
          ? describeAppointment(session.starts_at, session.service?.duration_minutes, session.coach?.timezone)
          : null;
        return (
          <div key={index} className="space-y-1">
            <p className="font-display font-extrabold">
              {many ? `Session ${index + 1}: ` : ''}
              {lessonTitle(session.service)}
              {typeof session.price_cents === 'number' && many && (
                <span className="font-sans font-normal text-brand-cream-muted"> · {formatMoney(session.price_cents)}</span>
              )}
            </p>
            {appointment && (
              <>
                <DetailRow label="Date">{appointment.date}</DetailRow>
                <DetailRow label="Time">{appointment.time}</DetailRow>
              </>
            )}
            <DetailRow label="Location">
              {session.location?.name ?? '—'}
              {session.location?.address && (
                <span className="block text-sm text-brand-cream-muted">{session.location.address}</span>
              )}
            </DetailRow>
            <DetailRow label="Coach">{session.coach?.name ?? '—'}</DetailRow>
            {session.riders && session.riders.length > 0 && (
              <DetailRow label={session.riders.length === 1 ? 'Rider' : 'Riders'}>
                {session.riders.map((r) => r.name).join(', ')}
              </DetailRow>
            )}
          </div>
        );
      })}

      {details.laterSessions.length > 0 && (
        <div>
          <p className="font-bold">Schedule later</p>
          <ul className="text-sm text-brand-cream-muted">
            {details.laterSessions.map((row) => (
              <li key={row.name}>
                {row.count} × {row.name}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
