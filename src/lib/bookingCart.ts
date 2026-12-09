// Replaces the old PHP $_SESSION-based staging of selected service/provider/
// location/riders across the multi-step booking flow (rm_store_selected_*,
// rm_store_riders_in_session). Uses sessionStorage so it survives page
// navigation within the booking flow but clears when the tab closes.
//
// The cart holds ONE item — a lesson with a quantity (up to
// MAX_SESSIONS_PER_ORDER), or a package — and one scheduled session per
// lesson being booked: a package's sessions are the ones its lessons require
// at checkout, the rest are scheduled later from My Lessons. Each session has
// its own coach, location and time. Riders are either the same on every
// session (cart.riders) or entered per lesson (session.riders) — the buyer
// chooses on the Rider Info step, and either way they can be changed per
// lesson afterwards on Manage Riders.
//
// Or the item is a service that isn't scheduled (a Custom Painted Helmet):
// a quantity from one provider, with no sessions or riders at all
// (migration unscheduled_purchases). It's chosen in the same flow (Buy Now,
// migration buy_now), which skips scheduling and riders for it.

export interface Rider {
  name: string;
  email: string;
  phone: string;
  is_minor: boolean;
  parent_name?: string;
  parent_email?: string;
}

export interface CartSession {
  // A package's sessions each name their lesson; a lesson item's don't.
  service_id?: string;
  provider_id?: string;
  location_id?: string;
  // The same on every session of an order: chosen once, beside the lesson.
  bike_type_id?: string;
  starts_at?: string;
  ends_at?: string;
  // Set only when each lesson has its own riders; otherwise the order's
  // shared riders go on every session.
  riders?: Rider[];
}

export type CartItem =
  | { kind: 'lesson'; service_id: string; quantity: number }
  | { kind: 'package'; package_id: string }
  | { kind: 'service'; service_id: string; provider_id: string; quantity: number };

export interface BookingCart {
  item?: CartItem;
  sessions: CartSession[];
  buyer?: { name: string; email: string; phone: string };
  riders: Rider[];
  // The booking flow's query string (?page=), so Edit Booking returns to the
  // same Book Now page's lessons.
  booking_search?: string;
}

// Matches max_sessions_per_order() (migration 0035); the server re-checks it.
export const MAX_SESSIONS_PER_ORDER = 10;

// Matches max_extra_riders(): how many riders beyond a lesson's own limit can
// be asked for. The server re-checks it, and refuses the checkout outright if
// the browser sends more.
export const MAX_EXTRA_RIDERS = 3;

const KEY = 'booking_cart';
const EMPTY: BookingCart = { sessions: [], riders: [] };

export function getCart(): BookingCart {
  const raw = sessionStorage.getItem(KEY);
  if (!raw) return { ...EMPTY };
  try {
    const cart = JSON.parse(raw) as BookingCart;
    // A cart saved by an older version of the site has no item — start over
    // rather than trying to make sense of it.
    if (!cart?.item || !Array.isArray(cart.sessions)) return { ...EMPTY };
    return { ...cart, riders: cart.riders ?? [] };
  } catch {
    return { ...EMPTY };
  }
}

export function setCart(cart: BookingCart) {
  sessionStorage.setItem(KEY, JSON.stringify(cart));
}

export function updateCart(patch: Partial<BookingCart>) {
  setCart({ ...getCart(), ...patch });
}

export function clearCart() {
  sessionStorage.removeItem(KEY);
}

// Something to buy: a lesson or package with its sessions, or a service
// that needs none.
export function cartHasItem(cart: BookingCart) {
  return !!cart.item && (cart.item.kind === 'service' || cart.sessions.length > 0);
}

// Where "Edit" goes back to: Buy Now, as it was opened.
export function editCartPath(cart: BookingCart) {
  return `/booking${cart.booking_search ?? ''}`;
}

// How many sessions this item is booking now.
export function sessionCount(cart: BookingCart) {
  return cart.sessions.length;
}

// Every session has a coach, bike type, location and time.
export function sessionsScheduled(cart: BookingCart) {
  return (
    cart.sessions.length > 0 &&
    cart.sessions.every((s) => s.provider_id && s.location_id && s.bike_type_id && s.starts_at && s.ends_at)
  );
}

// The booking flow spans these routes. Navigating anywhere else abandons
// the booking, so the site layout clears the cart (BookingFlowGuard in
// App.tsx). A card checkout that reached payment holds its slots
// server-side; Checkout releases them when it's left.
export function isBookingFlowPath(pathname: string) {
  return (
    pathname === '/booking' ||
    pathname.startsWith('/booking/') ||
    pathname === '/cart' ||
    pathname === '/checkout'
  );
}

// Router state marking a navigation back INTO the booking already in the
// cart — Cart's "Edit Booking" link, and browser Back from Cart. Any other
// arrival at /booking (Book Now links, a typed URL) starts a fresh booking.
export const RESUME_BOOKING_STATE = { resumeBooking: true } as const;

export function isResumeBookingState(state: unknown) {
  return (state as { resumeBooking?: boolean } | null)?.resumeBooking === true;
}

// The booking flow's own steps, before the cart.
export type BookingStep = 'selection' | 'datetime' | 'buyer' | 'riders';
const BOOKING_STEPS: BookingStep[] = ['selection', 'datetime', 'buyer', 'riders'];

// Resume state that reopens the booking at a chosen step — the step bar on
// Cart and Checkout. Without a step it resumes at Rider Info.
export function resumeBookingState(step?: BookingStep) {
  return step ? { resumeBooking: true, resumeStep: step } : RESUME_BOOKING_STATE;
}

export function resumeStepOf(state: unknown): BookingStep | null {
  const step = (state as { resumeStep?: string } | null)?.resumeStep;
  return BOOKING_STEPS.includes(step as BookingStep) ? (step as BookingStep) : null;
}
