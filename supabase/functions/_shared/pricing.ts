import { SupabaseClient } from 'npm:@supabase/supabase-js@2';

// The amount a charge must be for, from the server's own prices — never the
// browser's: a checkout is its held order's total (one lesson, several
// sessions of one lesson, or a package — priced when the order was created,
// migrations 0032 and 0035), a single lesson is its coach's organization's
// price (migration 0021), an event is the event's price less any coupon the
// customer entered (migration coupons).
export async function expectedAmountCents(
  supabase: SupabaseClient,
  request: {
    order_id?: string;
    provider_id?: string;
    service_id?: string;
    organization_id?: string;
    event_id?: string;
    seat_request_id?: string;
    coupon_code?: string; // events: a coupon the customer entered
    customer_email?: string; // events: who is using the coupon
  },
): Promise<{ cents: number } | { error: string; status: number }> {
  // A seat on a lesson that is already full. Checked FIRST, and before the
  // coach branch: a seat request carries a coach too, and that branch would
  // quote the whole lesson.
  //
  // The price is the one quoted when the coach approved it, not one worked
  // out now — the customer agreed to a number, and a catalogue change between
  // approval and payment must not move it.
  if (request.seat_request_id) {
    const { data, error } = await supabase
      .from('rider_seat_requests')
      .select('price_cents, status, bookings(providers(organization_id))')
      .eq('id', request.seat_request_id)
      .maybeSingle();
    if (error) return { error: error.message, status: 500 };
    if (!data) return { error: 'Request not found', status: 404 };
    if (data.status !== 'approved') {
      return {
        error: data.status === 'paid' ? 'That seat has already been paid for.' : 'That request has not been approved.',
        status: 409,
      };
    }
    // Paying under another organization's gateway would put the money in the
    // wrong account, so the two have to agree.
    const organizationId = (data as any).bookings?.providers?.organization_id;
    if (request.organization_id && organizationId !== request.organization_id) {
      return { error: 'Request not found', status: 404 };
    }
    return { cents: data.price_cents };
  }
  if (request.order_id) {
    const { data, error } = await supabase
      .from('orders')
      .select('total_cents, status')
      .eq('id', request.order_id)
      .maybeSingle();
    if (error) return { error: error.message, status: 500 };
    if (!data) return { error: 'Checkout not found', status: 404 };
    if (data.status !== 'pending') return { error: 'This checkout is no longer waiting for payment.', status: 409 };
    return { cents: data.total_cents };
  }
  if (request.provider_id) {
    if (!request.service_id) return { error: 'service_id is required', status: 400 };
    const { data, error } = await supabase.rpc('lesson_price_cents', {
      p_service_id: request.service_id,
      p_provider_id: request.provider_id,
    });
    if (error) return { error: error.message, status: 500 };
    if (data === null) return { error: "This lesson isn't available with this coach.", status: 409 };
    return { cents: data };
  }
  if (request.event_id) {
    const { data } = await supabase.from('events').select('price_cents, organization_id').eq('id', request.event_id).maybeSingle();
    if (!data || (request.organization_id && data.organization_id !== request.organization_id)) {
      return { error: 'Event not found', status: 404 };
    }
    if (request.coupon_code?.trim()) {
      const quote = await eventCouponQuote(supabase, request.event_id, request.coupon_code, request.customer_email);
      if ('error' in quote) return quote;
      return { cents: quote.total_cents };
    }
    return { cents: data.price_cents };
  }
  return { error: 'service_id and provider_id, or event_id, are required', status: 400 };
}

export interface CouponQuote {
  coupon_id: string;
  code: string;
  description: string;
  subtotal_cents: number;
  discount_cents: number;
  total_cents: number;
  reduces_commission: boolean;
}

// What a coupon takes off one registration for an event, or why it can't be
// used (the database words that for the customer).
export async function eventCouponQuote(
  supabase: SupabaseClient,
  eventId: string,
  code: string,
  buyerEmail: string | undefined,
): Promise<CouponQuote | { error: string; status: number }> {
  const { data, error } = await supabase.rpc('event_coupon_quote', {
    p_event_id: eventId,
    p_code: code,
    p_buyer_email: buyerEmail ?? '',
  });
  if (error) {
    return { error: error.message, status: error.code === '22023' ? 400 : error.code === 'P0002' ? 404 : 500 };
  }
  return data as CouponQuote;
}
