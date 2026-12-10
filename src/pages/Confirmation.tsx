import { Link, useParams, useSearchParams } from 'react-router-dom';
import BookingWizard from '../components/BookingWizard';

export default function Confirmation() {
  const { orderId } = useParams();
  const [searchParams] = useSearchParams();
  const paidByCheck = searchParams.get('payment') === 'check';
  const isPackage = searchParams.get('package') === '1';
  const fromCredit = searchParams.get('credit') === '1';
  // A service that isn't scheduled (a Custom Painted Helmet): a purchase,
  // with nothing booked and no riders.
  const isService = searchParams.get('service') === '1';

  return (
    <BookingWizard current="done" scheduled={!isService}>
    <div className="max-w-xl">
      <h1 className="text-2xl font-semibold mb-4">{isService ? 'Thank you for your order!' : "You're booked!"}</h1>
      <p className="text-gray-600 mb-2">Order confirmation: {orderId}</p>
      {paidByCheck && (
        <p className="text-gray-600 mb-2">
          You chose to pay by check — your order stays marked unpaid until your check is received.
        </p>
      )}
      {fromCredit && (
        <p className="text-gray-600 mb-2">
          That session came out of your package — nothing more to pay. Any sessions still left are on{' '}
          <Link to="/calendar" className="text-brand-gold underline">
            My Lessons
          </Link>
          .
        </p>
      )}
      {isPackage && (
        <p className="text-gray-600 mb-2">
          The rest of your package is yours to schedule whenever suits you, from{' '}
          <Link to="/calendar" className="text-brand-gold underline">
            My Lessons
          </Link>
          . Your confirmation email lists what's included and when it expires.
        </p>
      )}
      {isService ? (
        <p className="text-gray-600">
          A confirmation email with your order details is on its way. We'll be in touch about the next steps.
        </p>
      ) : (
        <p className="text-gray-600">
          Each rider will receive an email with a link to complete their required forms.
        </p>
      )}
    </div>
    </BookingWizard>
  );
}
