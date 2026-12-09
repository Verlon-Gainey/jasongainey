import { ReactNode, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { getCart, clearCart, BookingCart, RESUME_BOOKING_STATE, resumeBookingState, cartHasItem, editCartPath } from '../lib/bookingCart';
import BookingWizard, { WizardStepKey } from '../components/BookingWizard';
import { formatMoney, useCartDetails } from '../lib/bookingDetails';
import BookingSummary from '../components/BookingSummary';
import RestrictedNotice from '../components/RestrictedNotice';
import { mediaUrl } from '../lib/sitePages';
import { useSiteSettings } from '../lib/siteSettings';

export default function Cart() {
  // Read synchronously on first render — loading it in an effect briefly
  // flashed "Your cart is empty." before the real booking appeared.
  const [cart, setCart] = useState<BookingCart>(getCart);
  const details = useCartDetails(cart);
  const logo = mediaUrl(useSiteSettings()?.header_logo_path);
  const navigate = useNavigate();

  // The step bar: an earlier booking step reopens the booking there.
  function goToStep(step: WizardStepKey) {
    if (step === 'cart' || step === 'checkout') return;
    navigate(`/booking${cart.booking_search ?? ''}`, { state: resumeBookingState(step) });
  }

  function removeBooking() {
    clearCart();
    setCart(getCart());
  }

  if (!cartHasItem(cart) || !cart.item) {
    return (
      <div className="max-w-xl mx-auto px-6 py-16">
        <p className="mb-2">Your cart is empty.</p>
        <Link to="/booking" className="underline text-brand-gold">
          Buy Now
        </Link>
      </div>
    );
  }

  const isService = cart.item.kind === 'service';
  const price = details?.totalCents !== undefined ? formatMoney(details.totalCents) : '—';
  // A service's Price column is one unit's; a lesson's or package's is the item's.
  const unitPrice =
    isService && details?.purchase?.unitCents !== undefined ? formatMoney(details.purchase.unitCents) : price;

  const riders = cart.riders.filter((r) => r.name);
  const sessions = cart.sessions.length;
  // Riders entered per lesson are listed under each one in the summary above.
  const perLessonRiders = cart.sessions.some((s) => s.riders?.length);

  return (
    <CartFrame service={isService} onStepClick={goToStep}>
    <div>
      <Link
        to={editCartPath(cart)}
        state={RESUME_BOOKING_STATE}
        className="text-sm text-brand-cream-muted hover:text-brand-gold block mb-3"
      >
        {isService ? '← Edit Order' : '← Edit Booking'}
      </Link>
      <h1 className="text-3xl mb-6">Your Cart</h1>

      <RestrictedNotice details={details} />

      <div className="border-2 border-brand-gold rounded-2xl overflow-hidden mb-8">
        <div className="hidden sm:grid grid-cols-[3rem_6rem_1fr_7rem_7rem] gap-4 px-6 py-4 bg-white/5 border-b border-white/15 font-display font-extrabold text-lg">
          <span />
          <span />
          <span>{cart.item.kind === 'package' ? 'Package' : isService ? 'Service' : 'Lesson'}</span>
          <span>Price</span>
          <span>Subtotal</span>
        </div>

        <div className="grid sm:grid-cols-[3rem_6rem_1fr_7rem_7rem] gap-4 px-6 py-6 items-start">
          <button
            type="button"
            onClick={removeBooking}
            aria-label="Remove booking from cart"
            title="Remove"
            className="w-8 h-8 rounded-full border border-white/30 text-brand-cream-muted hover:border-red-500 hover:text-red-500"
          >
            ×
          </button>

          {/* The site's logo stands in for the lesson (lessons have no photo). */}
          {logo ? <img src={logo} alt="" className="w-24 h-24 object-contain rounded" /> : <div className="w-24 h-24" aria-hidden="true" />}

          <div>
            <BookingSummary details={details} />

            {cart.buyer && (
              <div className="pt-4">
                <p className="font-bold">{isService ? 'Ordered by' : 'Booked by'}</p>
                <p className="text-sm text-brand-cream-muted">
                  {[cart.buyer.name, cart.buyer.email, cart.buyer.phone].filter(Boolean).join(' · ')}
                </p>
              </div>
            )}

            {riders.length > 0 && !perLessonRiders && (
              <div className="pt-4">
                <p className="font-bold">
                  {riders.length === 1 ? 'Rider' : `Riders (${riders.length})`}
                  {sessions > 1 && <span className="font-normal text-brand-cream-muted"> · on every session</span>}
                </p>
                <ul className="text-sm text-brand-cream-muted space-y-1">
                  {riders.map((r, i) => (
                    <li key={i}>
                      {[r.name, r.email, r.phone].filter(Boolean).join(' · ')}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          <p>
            <span className="sm:hidden font-bold">Price: </span>
            {unitPrice}
          </p>
          <p>
            <span className="sm:hidden font-bold">Subtotal: </span>
            {price}
          </p>
        </div>
      </div>

      <div className="sm:ml-auto sm:max-w-sm border-2 border-brand-gold rounded-2xl p-6">
        <h2 className="text-2xl text-brand-gold mb-4">Cart Totals</h2>
        <div className="flex justify-between py-2 border-b border-white/15">
          <span>Subtotal</span>
          <span>{price}</span>
        </div>
        <div className="flex justify-between py-2 mb-6 font-bold text-lg">
          <span>Total</span>
          <span>{price}</span>
        </div>
        <Link
          to="/checkout"
          className="block w-full text-center px-4 py-3 rounded bg-brand-gold text-brand-black font-display font-extrabold text-lg hover:opacity-90"
        >
          Proceed to Checkout
        </Link>
      </div>
    </div>
    </CartFrame>
  );
}

// A service that isn't scheduled skips the booking's own steps.
function CartFrame({
  service,
  onStepClick,
  children,
}: {
  service: boolean;
  onStepClick: (step: WizardStepKey) => void;
  children: ReactNode;
}) {
  return (
    <BookingWizard current="cart" onStepClick={onStepClick} scheduled={!service}>
      {children}
    </BookingWizard>
  );
}
