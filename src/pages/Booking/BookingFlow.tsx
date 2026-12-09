import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { supabase } from '../../lib/supabaseClient';
import {
  BookingStep,
  CartSession,
  clearCart,
  getCart,
  isResumeBookingState,
  MAX_EXTRA_RIDERS,
  MAX_SESSIONS_PER_ORDER,
  RESUME_BOOKING_STATE,
  resumeStepOf,
  setCart,
  Rider,
} from '../../lib/bookingCart';
import MonthCalendar from '../../components/MonthCalendar';
import BookingWizard, { WIZARD_STEPS, WizardStepKey } from '../../components/BookingWizard';
import { offeredCategoryIds } from '../../lib/serviceCategories';
import { getFunctionErrorMessage } from '../../lib/functionError';
import { useAuth } from '../../lib/authContext';
import {
  dateInTimeZone,
  formatMoney,
  formatPlainDate,
  monthInTimeZone,
  timeZoneLabel,
  todayInTimeZone,
} from '../../lib/bookingDetails';
import { addressOf, isAddress } from '../../lib/emailAddress';
import { fetchCurrentFormTexts } from '../../lib/formText';

type Step = BookingStep;
type RidingMode = 'self' | 'other';

interface Coach {
  id: string;
  name: string;
  organization_id: string | null;
  // Every date and time on this page is shown in this zone — see coachTimezone.
  timezone: string | null;
}

interface Service {
  id: string;
  name: string;
  duration_minutes: number;
  price_cents: number;
  max_riders: number;
  category_id: string;
  restricted: boolean;
  sort_order: number;
  description: string | null;
  // Whether it's booked for a time (a lesson) or simply bought (a Custom
  // Painted Helmet): its service category says (service_categories.scheduled).
  scheduled: boolean;
  // Its service category, which heads its group in the Service dropdown.
  group_name: string;
  // Who provides it — the service category's provider type (Coach, Painter).
  provider_type: string | null;
}

interface Location {
  id: string;
  name: string;
}

interface BikeType {
  id: string;
  name: string;
}

interface PackageCredit {
  item_id: string;
  service_id: string;
  service_name: string;
  max_riders: number;
  remaining: number;
}

interface PackageOption {
  id: string;
  name: string;
  description: string | null;
  price_cents: number;
  organization_id: string;
  // Invitation only: listed only to a customer granted it (see grantedPackageIds).
  restricted: boolean;
  // Each lesson in the package, how many come with it and how many have to
  // be scheduled at checkout (migration 0032).
  lessons: { service_id: string; quantity: number; min_at_checkout: number }[];
}

interface Slot {
  start: string;
  end: string;
  location_id: string;
}

const BLANK_RIDER: Rider = { name: '', email: '', phone: '', is_minor: false };

// Coach/Lesson/Bike type/Location are four MUTUALLY FILTERING dropdowns on
// one screen — matching how the original system worked — not a fixed
// sequence. Picking any one filters the others to only valid combinations;
// clearing one widens the others back out based on whatever's still
// selected. No single table encodes every dimension together —
// provider_services, provider_locations, service_locations and bike_type_locations
// are each pairwise — so validity for any one dropdown is computed by
// intersecting against whichever of the OTHERS are currently selected. A
// lesson is offered at a location on a bike type only where both the lesson
// and the bike type are allowed there, so a chosen bike type narrows
// service_locations to the locations it allows (serviceLocationLinks), and
// everything else works from those. All
// the reference tables are small, so the whole dataset loads once and every
// recompute happens client-side instantly, rather than round-tripping to the
// server on each selection change.
//
// Whenever exactly one option remains valid for an unselected field, it
// auto-selects — whether that's because the other two selections
// narrowed it down to one, or simply because there's only one active
// coach system-wide to begin with (the same rule; with nothing else
// picked yet, "available" already equals "everything active"). This can
// cascade: auto-selecting a coach might itself narrow Location down to
// one, which then auto-selects too, and so on until nothing more changes.
function BookingFlow() {
  const navigate = useNavigate();
  const location = useLocation();
  // A package's credits belong to the buyer's account, so buying one needs
  // a signed-in customer (the server checks again).
  const { user } = useAuth();
  // Scheduling a session already paid for with a package credit
  // (?credit=<item id> from My Lessons): the lesson is fixed, there's no
  // payment, and the booking is made at the end of the riders step.
  const creditItemId = new URLSearchParams(location.search).get('credit') ?? '';
  const [credit, setCredit] = useState<
    PackageCredit & { package_name: string; expires_at: string | null; organization_id: string }
  >();
  const [creditError, setCreditError] = useState<string>();
  const [booking, setBooking] = useState(false);
  const [step, setStep] = useState<Step>('selection');
  // Buy Now from a page an organization owns, or the Organizations menu,
  // offers only that organization's services and packages.
  const organizationFilter = new URLSearchParams(location.search).get('organization') ?? '';

  // Each step replaces the page's content, so it starts at the top like a
  // new page.
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [step]);

  const [allCoaches, setAllCoaches] = useState<Coach[]>([]);
  const [organizationNames, setOrganizationNames] = useState<Map<string, string>>(new Map());
  const [allServices, setAllServices] = useState<Service[]>([]);
  const [allLocations, setAllLocations] = useState<Location[]>([]);
  const [allBikeTypes, setAllBikeTypes] = useState<BikeType[]>([]);
  const [coachServiceLinks, setCoachServiceLinks] = useState<{ provider_id: string; service_id: string }[]>([]);
  const [coachLocationLinks, setCoachLocationLinks] = useState<{ provider_id: string; location_id: string }[]>([]);
  // Where each lesson is taught — every row. See serviceLocationLinks for the
  // ones at locations the chosen bike type allows.
  const [allServiceLocationLinks, setAllServiceLocationLinks] = useState<{ service_id: string; location_id: string }[]>([]);
  const [bikeLocationLinks, setBikeLocationLinks] = useState<
    { bike_type_id: string; location_id: string; access: 'allowed' | 'restricted' }[]
  >([]);
  const [offerings, setOfferings] = useState<{ organization_id: string; service_id: string; price_cents: number }[]>([]);
  const [categories, setCategories] = useState<{ id: string; slug: string; restricted: boolean }[]>([]);
  // Packages this customer may buy: active ones, and invitation-only ones
  // they've been granted (migration 0034 decides what the database returns).
  const [packages, setPackages] = useState<PackageOption[]>([]);
  const [packageId, setPackageId] = useState<string>('');
  // The invitation-only packages granted to the signed-in customer, or null
  // until that's known. The packages query can't be trusted for this on its
  // own: staff read every package of their organization, granted or not.
  const [grantedPackageIds, setGrantedPackageIds] = useState<Set<string> | null>(null);
  // Likewise the invitation-only lessons granted to them directly. The
  // services query returns more than these: a package they may buy brings its
  // lessons along, but only for booking that package.
  const [grantedLessonIds, setGrantedLessonIds] = useState<Set<string> | null>(null);
  const [pageCategories, setPageCategories] = useState<{ page_key: string; category_id: string }[]>([]);
  const [bookingPageKeys, setBookingPageKeys] = useState<string[]>([]);
  // Whether the coach/lesson/location reference data has arrived. Until it
  // has, every option list is empty, so no selection may be judged invalid
  // (a reopened booking would otherwise lose its coach, lesson and location).
  const [referenceLoaded, setReferenceLoaded] = useState(false);

  const [coachId, setCoachId] = useState<string>('');
  const [selectedServiceId, setSelectedServiceId] = useState<string>('');
  const [selectedLocationId, setSelectedLocationId] = useState<string>('');
  // One bike type for the whole booking: every session is on it.
  const [selectedBikeTypeId, setSelectedBikeTypeId] = useState<string>('');
  // How many of a service that isn't scheduled (see buying).
  const [quantity, setQuantity] = useState(1);

  // Buying several sessions of one lesson: each is scheduled in turn, with
  // its own date and time (the coach and location are chosen once, above).
  const [sessions, setSessions] = useState<CartSession[]>([]);
  const [sessionIndex, setSessionIndex] = useState(0);

  const sessionServiceId = (index: number) => sessions[index]?.service_id ?? selectedServiceId;
  const sessionMaxRiders = (index: number) =>
    allServices.find((s) => s.id === sessionServiceId(index))?.max_riders ?? maxRiders;

  // What one extra seat on a session would cost: the lesson's price for the
  // organization teaching it, divided by the riders it takes. This mirrors
  // extra_rider_price_cents() so the customer sees the figure they will be
  // asked for — the server works it out again and is the one that counts.
  const sessionExtraRiderPriceCents = (index: number): number | null => {
    const service = allServices.find((s) => s.id === sessionServiceId(index));
    if (!service) return null;
    const organizationId = allCoaches.find((c) => c.id === sessions[index]?.provider_id)?.organization_id;
    const offering = offerings.find((o) => o.service_id === service.id && o.organization_id === organizationId);
    return Math.round((offering?.price_cents ?? service.price_cents) / Math.max(service.max_riders, 1));
  };

  // The shared-riders mode books one service across every session, and
  // checkout requires them all to be with the same organization, so the seat
  // costs the same whichever session is asked.
  const extraRiderPriceCents = (): number | null =>
    sessions.length > 0 ? sessionExtraRiderPriceCents(0) : null;
  // Each lesson's riders when they're kept apart; the shared list otherwise.
  const ridersFor = (index: number) => (ridersMode === 'per-session' ? sessionRiders[index] ?? [] : riders);

  const [date, setDate] = useState<string>('');
  const [viewMonth, setViewMonth] = useState<string>(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  });
  const [monthDays, setMonthDays] = useState<{ date: string; hasAvailability: boolean }[]>([]);
  const [monthLoading, setMonthLoading] = useState(false);
  const [slots, setSlots] = useState<Slot[]>([]);
  const [selectedSlot, setSelectedSlot] = useState<Slot>();

  const [ridingMode, setRidingMode] = useState<RidingMode | null>(null);
  // With more than one lesson, riders are either the same on every lesson or
  // entered per lesson (e.g. a five-lesson package for different students).
  const [ridersMode, setRidersMode] = useState<'same' | 'per-session'>('same');
  const [sessionRiders, setSessionRiders] = useState<Rider[][]>([]);
  const [buyer, setBuyer] = useState({ name: '', email: '', phone: '' });
  const [riders, setRiders] = useState<Rider[]>([]);

  // Only relevant when riding solo — the buyer IS the rider in that case,
  // so their own required-forms status gates checkout directly. Buying
  // for someone else means the buyer isn't the one attending, so none of
  // this applies to them at all.
  //
  // Each form the lesson's organization requires, with whether the buyer has
  // signed it (null while checking). Forms signed once per order aren't
  // asked for here: there is no order yet, and the order's forms email
  // brings them afterwards.
  const [requiredForms, setRequiredForms] = useState<{ slug: string; name: string; complete: boolean | null }[] | null>(null);

  const selectedPackage = packages.find((p) => p.id === packageId);
  // The lessons a package needs scheduled at checkout, one entry per session.
  const packageSessionServices = useMemo(
    () =>
      (selectedPackage?.lessons ?? []).flatMap((lesson) =>
        Array.from({ length: lesson.min_at_checkout }, () => lesson.service_id),
      ),
    [selectedPackage],
  );
  const selectedService = allServices.find((s) => s.id === selectedServiceId);
  // A service that isn't scheduled (a Custom Painted Helmet) is simply
  // bought: no bike type, location, date or riders — a quantity, the buyer's
  // details, and into the cart.
  const buying = !credit && !selectedPackage && !!selectedService && !selectedService.scheduled;
  // Every date and time in this flow is shown in the COACH's timezone, not
  // the customer's: the lesson happens where the coach is, so someone
  // booking a Tennessee coach from California should be reading Central
  // time throughout. The availability functions already work in this zone
  // (a "date" from the calendar is a coach-local calendar day, and a slot's
  // start is a UTC instant), so this is what turns their answers back into
  // the right wall clock. Undefined falls back to the browser's zone, the
  // same fallback describeAppointment uses on Cart and Checkout.
  const coachTimezone = allCoaches.find((c) => c.id === coachId)?.timezone ?? undefined;
  // "CDT" / "Central Daylight Time", resolved on the day being booked —
  // whether a zone is on daylight time depends on the lesson's date, not
  // on when the page happened to load.
  const timeZoneShort = timeZoneLabel(coachTimezone, 'short', date || undefined);
  const timeZoneLong = timeZoneLabel(coachTimezone, 'long', date || undefined);
  // How many sessions have to be scheduled before checkout. A package says
  // so per lesson (min_at_checkout, summed by packageSessionServices);
  // buying a lesson outright means the one being bought. Everything past
  // this is optional — added from the date/time step, removable there too.
  const requiredSessionCount = selectedPackage ? packageSessionServices.length : 1;
  // A package includes a set number of each lesson, and whatever isn't
  // scheduled now becomes a credit to book later from My Lessons. These are
  // the lessons that still have room, so "Book another session" knows what
  // it's allowed to add — and, when more than one is left, can ask which.
  const addablePackageLessons = useMemo(() => {
    if (!selectedPackage) return [];
    return selectedPackage.lessons
      .map((lesson) => ({
        service_id: lesson.service_id,
        name: allServices.find((s) => s.id === lesson.service_id)?.name ?? 'Lesson',
        remaining: lesson.quantity - sessions.filter((s) => s.service_id === lesson.service_id).length,
      }))
      .filter((lesson) => lesson.remaining > 0);
  }, [selectedPackage, allServices, sessions]);
  // Scheduling a package credit books exactly the one session it pays for.
  const canAddSession = credit
    ? false
    : selectedPackage
      ? addablePackageLessons.length > 0
      : sessions.length < MAX_SESSIONS_PER_ORDER;
  // Whether this is the end of the list, and so whether booking another is
  // an option here — mid-list, the only way on is the next session.
  const isLastSession = sessionIndex + 1 >= sessions.length;
  const stillRequiredAfterThis = Math.max(0, requiredSessionCount - (sessionIndex + 1));
  // The sessions settled so far, for the line under the date/time heading.
  const alreadyScheduled = sessions
    .slice(0, sessionIndex)
    .filter((session) => session.starts_at)
    .map((session) =>
      new Date(session.starts_at!).toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: coachTimezone,
      }),
    );
  // Riders have to fit every lesson being booked.
  const maxRiders = credit
    ? credit.max_riders
    : selectedPackage
    ? Math.min(
        ...selectedPackage.lessons.map((l) => allServices.find((s) => s.id === l.service_id)?.max_riders ?? 1),
        ...[Infinity],
      )
    : (selectedService?.max_riders ?? 1);

  useEffect(() => {
    Promise.all([
      supabase.from('providers_public').select('id, name, organization_id, timezone').eq('active', true),
      // Every service: a scheduled one is booked for a time, any other is
      // simply bought (service_categories.scheduled, migration buy_now).
      supabase
        .from('services')
        .select(
          'id, name, description, duration_minutes, price_cents, max_riders, category_id, restricted, sort_order, lesson_categories!inner(service_categories!inner(scheduled, name, provider_types(name)))',
        )
        .eq('active', true),
      supabase.from('locations').select('id, name').eq('status', 'visible').order('sort_order').order('name'),
      supabase.from('provider_services').select('provider_id, service_id'),
      supabase.from('provider_locations').select('provider_id, location_id'),
      supabase.from('service_locations').select('service_id, location_id'),
      supabase.from('bike_type_locations').select('bike_type_id, location_id, access'),
      supabase.from('organization_services').select('organization_id, service_id, price_cents').eq('active', true),
      supabase
        .from('lesson_categories')
        .select('id, slug, restricted, service_categories!inner(sort_order)')
        .order('sort_order')
        .order('created_at'),
      supabase.from('booking_page_categories').select('page_key, category_id'),
      supabase.from('booking_pages').select('key'),
      supabase.from('bike_types').select('id, name').order('sort_order').order('name'),
      supabase
        .from('packages')
        .select('id, name, description, price_cents, organization_id, restricted, package_services(service_id, quantity, min_at_checkout, sort_order)')
        .eq('active', true)
        .order('name'),
      supabase.from('organizations_public').select('id, name'),
    ]).then(([coaches, services, locations, csLinks, clLinks, slLinks, blLinks, offeringRows, categoryRows, pageRows, bookingPageRows, bikeTypeRows, packageRows, organizationRows]) => {
      setOrganizationNames(new Map((organizationRows.data ?? []).map((o) => [o.id as string, o.name as string])));
      type PackageRow = Omit<PackageOption, 'lessons'> & {
        package_services: (PackageOption['lessons'][number] & { sort_order: number })[] | null;
      };
      setPackages(
        ((packageRows.data ?? []) as PackageRow[]).map((p) => ({
          id: p.id,
          name: p.name,
          description: p.description,
          price_cents: p.price_cents,
          organization_id: p.organization_id,
          restricted: p.restricted,
          lessons: [...(p.package_services ?? [])]
            .sort((a, b) => a.sort_order - b.sort_order)
            .map(({ service_id, quantity, min_at_checkout }) => ({ service_id, quantity, min_at_checkout })),
        })),
      );
      setAllCoaches(coaches.data ?? []);
      // Lessons in the order set on Categories: by service category, then
      // category, then their place within it, then by name. The query
      // already orders categories within a service category.
      // A to-one embed, though the untyped client calls it an array.
      const serviceCategoryOrder = (c: { service_categories: unknown }) =>
        (c.service_categories as { sort_order?: number } | null)?.sort_order ?? 0;
      const orderedCategories = [...(categoryRows.data ?? [])].sort(
        (a, b) => serviceCategoryOrder(a) - serviceCategoryOrder(b),
      );
      const categoryPosition = new Map(orderedCategories.map((c, index) => [c.id, index]));
      // The to-one embeds, though the untyped client calls them arrays.
      type ServiceRow = Omit<Service, 'scheduled' | 'group_name' | 'provider_type'> & {
        lesson_categories: {
          service_categories: { scheduled: boolean; name: string; provider_types: { name: string } | null };
        };
      };
      setAllServices(
        ((services.data ?? []) as unknown as ServiceRow[])
          .map(({ lesson_categories, ...service }) => ({
            ...service,
            scheduled: lesson_categories.service_categories.scheduled,
            group_name: lesson_categories.service_categories.name,
            provider_type: lesson_categories.service_categories.provider_types?.name ?? null,
          }))
          .sort(
          (a, b) =>
            (categoryPosition.get(a.category_id) ?? 0) - (categoryPosition.get(b.category_id) ?? 0) ||
            a.sort_order - b.sort_order ||
            a.name.localeCompare(b.name),
        ),
      );
      setAllLocations(locations.data ?? []);
      setCoachServiceLinks(csLinks.data ?? []);
      setCoachLocationLinks(clLinks.data ?? []);
      setAllServiceLocationLinks(slLinks.data ?? []);
      setAllBikeTypes(bikeTypeRows.data ?? []);
      setBikeLocationLinks(blLinks.data ?? []);
      setOfferings(offeringRows.data ?? []);
      setCategories(orderedCategories.map(({ id, slug, restricted }) => ({ id, slug, restricted })));
      setPageCategories(pageRows.data ?? []);
      setBookingPageKeys((bookingPageRows.data ?? []).map((row) => row.key));
      setReferenceLoaded(true);
    });
  }, []);

  // Signed out, nobody has been granted anything. Otherwise ask the database,
  // again whenever the account changes.
  useEffect(() => {
    if (!user) {
      setGrantedPackageIds(new Set());
      setGrantedLessonIds(new Set());
      return;
    }
    let current = true;
    setGrantedPackageIds(null);
    setGrantedLessonIds(null);
    Promise.all([supabase.rpc('granted_package_ids'), supabase.rpc('granted_lesson_ids')]).then(([packageIds, lessonIds]) => {
      if (!current) return;
      setGrantedPackageIds(new Set((packageIds.data ?? []) as string[]));
      setGrantedLessonIds(new Set((lessonIds.data ?? []) as string[]));
    });
    return () => {
      current = false;
    };
  }, [user?.id]);

  // The credit named in the URL, from the customer's own packages.
  useEffect(() => {
    if (!creditItemId) return;
    if (!user) {
      setCreditError('Sign in to schedule a session from your package.');
      return;
    }
    supabase.functions
      .invoke('get-calendar', { body: { month: new Date().toISOString().slice(0, 7) } })
      .then(({ data }) => {
        for (const pkg of data?.packages ?? []) {
          const match = (pkg.credits ?? []).find((c: PackageCredit) => c.item_id === creditItemId);
          if (match) {
            if (pkg.expired) setCreditError(`${pkg.name} has expired.`);
            else if (match.remaining < 1) setCreditError(`No ${match.service_name} sessions left in ${pkg.name}.`);
            else {
              setCredit({
                ...match,
                package_name: pkg.name,
                expires_at: pkg.expires_at,
                organization_id: pkg.organization_id,
              });
              setSelectedServiceId(match.service_id);
            }
            return;
          }
        }
        setCreditError("That package session couldn't be found.");
      });
  }, [creditItemId, user]);

  // Arriving at /booking either resumes the booking already in the cart or
  // starts a brand-new one. Resuming is what makes "Edit Booking" and
  // browser Back from Cart work — both arrive with RESUME_BOOKING_STATE.
  // Any other arrival (Book Now links, a typed URL) is a fresh start, so an
  // old, partially processed booking is cleared rather than leaking its
  // selections, slot, buyer or riders into the new one.
  //
  // Only a booking that reached "Add to Cart" is resumable — that's the
  // only place the resume state is set — so everything is already in the
  // cart; restore it into local state and resume at the step asked for (a
  // step clicked in the step bar on Cart or Checkout), otherwise the last
  // real step (Rider Info).
  useEffect(() => {
    const cart = getCart();
    // A service that isn't scheduled: its provider, quantity and buyer.
    if (isResumeBookingState(location.state) && cart.item?.kind === 'service' && cart.buyer) {
      setSelectedServiceId(cart.item.service_id);
      setCoachId(cart.item.provider_id);
      setQuantity(cart.item.quantity);
      setBuyer(cart.buyer);
      setStep(resumeStepOf(location.state) === 'selection' ? 'selection' : 'buyer');
      return;
    }
    if (
      !isResumeBookingState(location.state) ||
      !cart.item ||
      cart.sessions.length === 0 ||
      !cart.sessions.every((s) => s.provider_id && s.location_id && s.bike_type_id && s.starts_at && s.ends_at) ||
      !cart.buyer ||
      !cart.riders?.length
    ) {
      clearCart();
      return;
    }
    const first = cart.sessions[0]!;
    if (cart.item.kind === 'package') setPackageId(cart.item.package_id);
    setSelectedServiceId(cart.item.kind === 'lesson' ? cart.item.service_id : first.service_id!);
    setSessions(cart.sessions);
    setSessionIndex(cart.sessions.length - 1);
    setCoachId(first.provider_id!);
    setSelectedLocationId(first.location_id!);
    setSelectedBikeTypeId(first.bike_type_id!);
    // date/viewMonth deliberately aren't set here: which calendar day this
    // slot falls on depends on the coach's timezone, which arrives with the
    // reference data further down. The effect below fills them in then.
    setSelectedSlot({ start: first.starts_at!, end: first.ends_at!, location_id: first.location_id! });
    setBuyer(cart.buyer);
    setRiders(cart.riders);
    // Riding mode isn't stored directly — inferred from whether Rider 1
    // matches the buyer exactly, which is exactly what selectRidingMode's
    // 'self' branch produces. Getting this right matters: guessing wrong
    // would make the riding-mode effect below overwrite Rider 1 the
    // moment the step renders.
    if (cart.riders[0]?.email === cart.buyer.email && cart.riders[0]?.name === cart.buyer.name) {
      setRidingMode('self');
    } else {
      setRidingMode('other');
    }
    setStep(resumeStepOf(location.state) ?? 'riders');
  }, []);

  const bikeAllowedAt = (bikeTypeId: string, locationId: string) =>
    bikeLocationLinks.some((x) => x.bike_type_id === bikeTypeId && x.location_id === locationId);
  // Restricted: still bookable, but the coach approves the booking, and the
  // location says so in the list once a bike type is chosen.
  const locationOptionLabel = (l: Location) =>
    selectedBikeTypeId &&
    bikeLocationLinks.some(
      (x) => x.bike_type_id === selectedBikeTypeId && x.location_id === l.id && x.access === 'restricted',
    )
      ? `${l.name} (bike type restricted)`
      : l.name;

  // The lesson/location rows at locations the chosen bike type allows, or all
  // of them while none is chosen. Every other dropdown narrows by these, so
  // choosing a bike type leaves only lessons and locations it can be ridden at.
  const serviceLocationLinks = useMemo(
    () =>
      selectedBikeTypeId
        ? allServiceLocationLinks.filter((x) => bikeAllowedAt(selectedBikeTypeId, x.location_id))
        : allServiceLocationLinks,
    [allServiceLocationLinks, bikeLocationLinks, selectedBikeTypeId],
  );

  // A coach can be booked for a lesson only when they teach it AND their
  // organization offers it (migration 0021), at that organization's price.
  // Narrowed to one organization's, when Buy Now came from its page.
  const bookableLinks = useMemo(() => {
    const organizationOf = new Map(allCoaches.map((c) => [c.id, c.organization_id]));
    return coachServiceLinks.filter(
      (l) =>
        (!organizationFilter || organizationOf.get(l.provider_id) === organizationFilter) &&
        offerings.some((o) => o.service_id === l.service_id && o.organization_id === organizationOf.get(l.provider_id)),
    );
  }, [coachServiceLinks, allCoaches, offerings, organizationFilter]);
  const isScheduled = (serviceId: string) => allServices.find((s) => s.id === serviceId)?.scheduled ?? true;

  // A lesson's price for the selected coach, or across the coaches who can
  // teach it (at the selected location) — "from $X" when their
  // organizations charge different prices.
  function priceLabel(serviceId: string) {
    const coachIds = bookableLinks
      .filter((l) => l.service_id === serviceId && (!coachId || l.provider_id === coachId))
      .filter((l) => !selectedLocationId || coachLocationLinks.some((x) => x.provider_id === l.provider_id && x.location_id === selectedLocationId))
      .map((l) => l.provider_id);
    const prices = [
      ...new Set(
        coachIds.flatMap((id) => {
          const organizationId = allCoaches.find((c) => c.id === id)?.organization_id;
          return offerings.filter((o) => o.service_id === serviceId && o.organization_id === organizationId).map((o) => o.price_cents);
        }),
      ),
    ].sort((a, b) => a - b);
    if (prices.length === 0) return '';
    const amount = `$${(prices[0] / 100).toFixed(2)}`;
    return prices.length === 1 ? amount : `from ${amount}`;
  }

  // Only the lessons in the categories this Book Now page offers (?page=, see
  // serviceCategories.ts), plus invitation-only lessons the customer has been
  // granted directly (migration 0034), whichever page they came from. Coaches
  // and locations narrow to those that go with at least one offered lesson.
  //
  // The database also returns invitation-only lessons that come with a package
  // the customer may buy (20261113183548). Those belong on the page, like any
  // invitation-only lesson, but only inside their package: pageServiceIds
  // places packages, and offeredServices leaves them out.
  const offeredCategories = useMemo(
    () => offeredCategoryIds(location.search, categories, pageCategories, bookingPageKeys),
    [location.search, categories, pageCategories, bookingPageKeys],
  );
  const pageServiceIds = useMemo(
    () => new Set(allServices.filter((s) => s.restricted || offeredCategories.has(s.category_id)).map((s) => s.id)),
    [allServices, offeredCategories],
  );
  const offeredServices = useMemo(
    () =>
      credit
        ? allServices.filter((s) => s.id === credit.service_id)
        : allServices.filter((s) =>
            s.restricted ? grantedLessonIds?.has(s.id) === true : offeredCategories.has(s.category_id),
          ),
    [allServices, offeredCategories, credit, grantedLessonIds],
  );
  const offeredServiceIds = useMemo(() => new Set(offeredServices.map((s) => s.id)), [offeredServices]);

  // Available options for each dropdown, given whatever the OTHER two are
  // currently set to. Each constraint only applies if that other field
  // actually has a selection — with nothing else picked, everything's
  // available.
  const availableCoaches = useMemo(
    () =>
      allCoaches.filter((c) => {
        if (credit) {
          return (
            c.organization_id === credit.organization_id &&
            bookableLinks.some((l) => l.provider_id === c.id && l.service_id === credit.service_id) &&
            (!selectedLocationId || coachLocationLinks.some((l) => l.provider_id === c.id && l.location_id === selectedLocationId))
          );
        }
        if (selectedPackage) {
          return (
            c.organization_id === selectedPackage.organization_id &&
            selectedPackage.lessons.every((lesson) =>
              bookableLinks.some((l) => l.provider_id === c.id && l.service_id === lesson.service_id),
            ) &&
            (!selectedLocationId || coachLocationLinks.some((l) => l.provider_id === c.id && l.location_id === selectedLocationId))
          );
        }
        // Some service they provide (the chosen one, if any) has to fit the
        // rest of the choices. One that isn't scheduled always does: it has
        // no location or bike type. A scheduled one needs the provider at
        // the chosen location, and, on a chosen bike type, somewhere they go
        // that it's taught on it.
        return bookableLinks.some(
          (l) =>
            l.provider_id === c.id &&
            (selectedServiceId ? l.service_id === selectedServiceId : offeredServiceIds.has(l.service_id)) &&
            (!isScheduled(l.service_id) ||
              ((!selectedLocationId ||
                coachLocationLinks.some((x) => x.provider_id === c.id && x.location_id === selectedLocationId)) &&
                (!selectedBikeTypeId ||
                  serviceLocationLinks.some(
                    (x) =>
                      x.service_id === l.service_id &&
                      coachLocationLinks.some((y) => y.provider_id === c.id && y.location_id === x.location_id),
                  )))),
        );
      }),
    [allCoaches, allServices, selectedServiceId, selectedLocationId, selectedBikeTypeId, bookableLinks, coachLocationLinks, serviceLocationLinks, offeredServiceIds, selectedPackage, credit],
  );

  const availableServices = useMemo(
    () =>
      offeredServices.filter((s) => {
        if (!bookableLinks.some((l) => l.service_id === s.id)) return false;
        if (coachId && !bookableLinks.some((l) => l.service_id === s.id && l.provider_id === coachId)) return false;
        // Location and bike type don't apply to what isn't scheduled.
        if (!s.scheduled) return true;
        if (selectedLocationId && !serviceLocationLinks.some((l) => l.service_id === s.id && l.location_id === selectedLocationId)) return false;
        if (selectedBikeTypeId && !serviceLocationLinks.some((l) => l.service_id === s.id)) return false;
        return true;
      }),
    [offeredServices, coachId, selectedLocationId, selectedBikeTypeId, bookableLinks, serviceLocationLinks],
  );

  // Packages sit in the Lesson dropdown beside the lessons, narrowed the same
  // way: one belongs on this Book Now page when any of its lessons does, and
  // stays available while some coach from its organization teaches every one
  // of its lessons — that coach, if one is chosen, and at the chosen location,
  // where every one of its lessons is taught. An invitation-only package is
  // listed only to a signed-in customer it has been granted to.
  const availablePackages = useMemo(
    () =>
      credit
        ? []
        : packages.filter((p) => {
            if (organizationFilter && p.organization_id !== organizationFilter) return false;
            if (p.restricted && !grantedPackageIds?.has(p.id)) return false;
            if (!p.lessons.some((lesson) => pageServiceIds.has(lesson.service_id))) return false;
            if (
              selectedLocationId &&
              !p.lessons.every((lesson) =>
                serviceLocationLinks.some((x) => x.location_id === selectedLocationId && x.service_id === lesson.service_id),
              )
            ) {
              return false;
            }
            return allCoaches.some(
              (c) =>
                c.organization_id === p.organization_id &&
                (!coachId || c.id === coachId) &&
                p.lessons.every((lesson) =>
                  bookableLinks.some((l) => l.provider_id === c.id && l.service_id === lesson.service_id),
                ) &&
                (!selectedLocationId ||
                  coachLocationLinks.some((l) => l.provider_id === c.id && l.location_id === selectedLocationId)),
            );
          }),
    [credit, organizationFilter, packages, grantedPackageIds, pageServiceIds, selectedLocationId, serviceLocationLinks, allCoaches, coachId, bookableLinks, coachLocationLinks],
  );

  // Bike types allowed somewhere a lesson the customer could book is taught —
  // the chosen lesson, or every lesson of the chosen package, or any offered
  // lesson some coach (the chosen one, if any) teaches — at the chosen
  // location, or at somewhere the chosen coach goes.
  const availableBikeTypes = useMemo(
    () =>
      allBikeTypes.filter((bike) => {
        const links = allServiceLocationLinks.filter(
          (x) =>
            bikeAllowedAt(bike.id, x.location_id) &&
            (!selectedLocationId || x.location_id === selectedLocationId) &&
            (!coachId || coachLocationLinks.some((l) => l.provider_id === coachId && l.location_id === x.location_id)),
        );
        if (selectedPackage) {
          return selectedPackage.lessons.every((lesson) => links.some((x) => x.service_id === lesson.service_id));
        }
        return links.some(
          (x) =>
            (selectedServiceId ? x.service_id === selectedServiceId : offeredServiceIds.has(x.service_id)) &&
            bookableLinks.some((l) => l.service_id === x.service_id && (!coachId || l.provider_id === coachId)),
        );
      }),
    [allBikeTypes, allServiceLocationLinks, bikeLocationLinks, selectedLocationId, coachId, coachLocationLinks, selectedPackage, selectedServiceId, offeredServiceIds, bookableLinks],
  );

  const availableLocations = useMemo(
    () =>
      allLocations.filter((l) => {
        if (selectedPackage) {
          return (
            selectedPackage.lessons.every((lesson) =>
              serviceLocationLinks.some((x) => x.location_id === l.id && x.service_id === lesson.service_id),
            ) && (!coachId || coachLocationLinks.some((x) => x.location_id === l.id && x.provider_id === coachId))
          );
        }
        if (!serviceLocationLinks.some((x) => x.location_id === l.id && offeredServiceIds.has(x.service_id))) return false;
        if (coachId && !coachLocationLinks.some((x) => x.location_id === l.id && x.provider_id === coachId)) return false;
        if (selectedServiceId && !serviceLocationLinks.some((x) => x.location_id === l.id && x.service_id === selectedServiceId)) return false;
        return true;
      }),
    [allLocations, coachId, selectedServiceId, coachLocationLinks, serviceLocationLinks, offeredServiceIds, selectedPackage],
  );

  // If a change to one dropdown makes a DIFFERENT dropdown's current
  // selection no longer valid, that selection clears automatically —
  // e.g. picking a coach who doesn't teach the currently-selected service
  // clears the service, rather than leaving an impossible combination
  // sitting there silently.
  useEffect(() => {
    if (referenceLoaded && grantedLessonIds && selectedServiceId && !availableServices.some((s) => s.id === selectedServiceId)) {
      setSelectedServiceId('');
    }
  }, [referenceLoaded, grantedLessonIds, availableServices, selectedServiceId]);

  useEffect(() => {
    if (referenceLoaded && grantedPackageIds && packageId && !availablePackages.some((p) => p.id === packageId)) {
      setPackageId('');
    }
  }, [referenceLoaded, grantedPackageIds, availablePackages, packageId]);

  useEffect(() => {
    if (referenceLoaded && selectedLocationId && !availableLocations.some((l) => l.id === selectedLocationId)) {
      setSelectedLocationId('');
    }
  }, [referenceLoaded, availableLocations, selectedLocationId]);

  useEffect(() => {
    if (referenceLoaded && selectedBikeTypeId && !availableBikeTypes.some((b) => b.id === selectedBikeTypeId)) {
      setSelectedBikeTypeId('');
    }
  }, [referenceLoaded, availableBikeTypes, selectedBikeTypeId]);

  useEffect(() => {
    if (referenceLoaded && coachId && !availableCoaches.some((c) => c.id === coachId)) {
      setCoachId('');
    }
  }, [referenceLoaded, availableCoaches, coachId]);

  // A coach's own Book Now (?coach=<id>, from their page or About Us card)
  // starts with that coach selected, once the options have loaded; the
  // dropdowns' usual filtering then narrows lessons and locations to theirs.
  // Only once, so the customer can still pick someone else or "Any coach"; a
  // resumed booking keeps its own coach.
  const presetCoachId = (() => {
    // ?coach= is the old name, still in links already shared.
    const params = new URLSearchParams(location.search);
    return params.get('provider') ?? params.get('coach') ?? '';
  })();
  const presetCoachApplied = useRef(false);
  useEffect(() => {
    if (!referenceLoaded || presetCoachApplied.current) return;
    presetCoachApplied.current = true;
    if (!coachId && availableCoaches.some((c) => c.id === presetCoachId)) setCoachId(presetCoachId);
  }, [referenceLoaded, availableCoaches, coachId, presetCoachId]);

  // A link to one service (?service=, and the old /order links) starts with
  // it chosen, the same way.
  const presetServiceId = new URLSearchParams(location.search).get('service') ?? '';
  const presetServiceApplied = useRef(false);
  useEffect(() => {
    if (!referenceLoaded || !grantedLessonIds || presetServiceApplied.current) return;
    presetServiceApplied.current = true;
    if (!selectedServiceId && availableServices.some((s) => s.id === presetServiceId)) setSelectedServiceId(presetServiceId);
  }, [referenceLoaded, grantedLessonIds, availableServices, selectedServiceId, presetServiceId]);

  // What the same person sells for another organization they work for
  // (site_service_offers matches the person, not the record): someone who
  // coaches for one organization and paints for another has a page that
  // belongs to one of them, so the other's offer gets a link of its own.
  const [presetOffers, setPresetOffers] = useState<
    { provider_id: string; service_id: string; service_name: string; provider_name: string; organization_name: string }[]
  >([]);
  useEffect(() => {
    if (!presetCoachId) return;
    supabase
      .rpc('site_service_offers', { p_provider_id: presetCoachId })
      .then(({ data }) => setPresetOffers(((data ?? []) as typeof presetOffers).filter((o) => o.provider_id !== presetCoachId)));
  }, [presetCoachId]);

  // Auto-select the only remaining option whenever exactly one is valid
  // and nothing's currently chosen for that field — whether that's
  // because filtering narrowed it down to one (e.g. only one coach can
  // teach the currently-selected lesson), or simply because there's only
  // one active coach in the whole system to begin with (the same rule,
  // just the unfiltered case: with nothing else selected yet, "available
  // coaches" already equals "all active coaches"). These run alongside
  // the clear-on-invalid effects above, not instead of them — together
  // they mean a selection is always either the user's real choice or the
  // one remaining option, never an ambiguous default sitting on screen
  // when there's nothing left to choose between.
  useEffect(() => {
    if (referenceLoaded && !coachId && availableCoaches.length === 1) {
      setCoachId(availableCoaches[0].id);
    }
  }, [referenceLoaded, availableCoaches, coachId]);

  // The Lesson dropdown holds packages too, so it's the only remaining
  // option across both that selects itself.
  useEffect(() => {
    if (!referenceLoaded || !grantedPackageIds || !grantedLessonIds || selectedServiceId || packageId) return;
    if (availableServices.length + availablePackages.length !== 1) return;
    if (availableServices.length === 1) setSelectedServiceId(availableServices[0].id);
    else setPackageId(availablePackages[0].id);
  }, [referenceLoaded, grantedPackageIds, grantedLessonIds, availableServices, availablePackages, selectedServiceId, packageId]);

  useEffect(() => {
    if (referenceLoaded && !selectedLocationId && availableLocations.length === 1) {
      setSelectedLocationId(availableLocations[0].id);
    }
  }, [referenceLoaded, availableLocations, selectedLocationId]);

  useEffect(() => {
    if (referenceLoaded && !selectedBikeTypeId && availableBikeTypes.length === 1) {
      setSelectedBikeTypeId(availableBikeTypes[0].id);
    }
  }, [referenceLoaded, availableBikeTypes, selectedBikeTypeId]);

  useEffect(() => {
    if (!credit || !user) return;
    setBuyer((prev) =>
      prev.name || prev.email
        ? prev
        : { name: (user.user_metadata?.full_name as string) ?? '', email: user.email ?? '', phone: '' },
    );
  }, [credit, user]);

  // When riding themselves, the buyer IS Rider 1 — keep rider[0] synced to
  // whatever they type into the buyer fields, rather than making them
  // enter the same name/email/phone twice.
  useEffect(() => {
    if (ridingMode !== 'self') return;
    const asRider = { name: buyer.name, email: buyer.email, phone: buyer.phone, is_minor: false };
    setRiders((prev) => [asRider, ...prev.slice(1)]);
    setSessionRiders((prev) => prev.map((list) => [asRider, ...list.slice(1)]));
  }, [ridingMode, buyer.name, buyer.email, buyer.phone]);

  // Switching to per-lesson riders starts each lesson from what's already
  // been typed, trimmed to that lesson's rider limit.
  function chooseRidersMode(mode: 'same' | 'per-session') {
    if (mode === 'per-session') {
      setSessionRiders(sessions.map((_, index) => riders.slice(0, sessionMaxRiders(index)).map((r) => ({ ...r }))));
    }
    setRidersMode(mode);
  }

  // Sessions can be added after per-lesson riders were chosen — the step bar
  // goes back to Select Date/Time, and "Book another session" adds one there.
  // Give a new lesson its own blank rider row, so it asks to be filled in
  // rather than showing nothing and quietly blocking Add to Cart.
  useEffect(() => {
    if (ridersMode !== 'per-session') return;
    setSessionRiders((prev) =>
      prev.length === sessions.length ? prev : sessions.map((_, i) => prev[i] ?? [{ ...BLANK_RIDER }]),
    );
  }, [sessions.length, ridersMode]);

  function updateSessionRider(index: number, riderIndex: number, field: keyof Rider, value: string) {
    setSessionRiders((prev) =>
      prev.map((list, i) =>
        i === index ? list.map((r, j) => (j === riderIndex ? { ...r, [field]: value } : r)) : list,
      ),
    );
  }

  function addSessionRider(index: number) {
    setSessionRiders((prev) =>
      prev.map((list, i) => (i === index && list.length < sessionMaxRiders(index) ? [...list, { ...BLANK_RIDER }] : list)),
    );
  }

  // The same extra-rider request, for the lesson-by-lesson rider mode. Each
  // session asks its own coach, so a full lesson here does not stop another
  // on the same order.
  function requestExtraSessionRider(index: number) {
    setSessionRiders((prev) =>
      prev.map((list, i) =>
        i === index && list.length < sessionMaxRiders(index) + MAX_EXTRA_RIDERS ? [...list, { ...BLANK_RIDER }] : list,
      ),
    );
  }

  function removeSessionRider(index: number, riderIndex: number) {
    setSessionRiders((prev) => prev.map((list, i) => (i === index ? list.filter((_, j) => j !== riderIndex) : list)));
  }

  function proceedToDatetime() {
    if (!coachId || !selectedLocationId || !selectedBikeTypeId) return;
    if (credit) {
      const next = [
        {
          service_id: credit.service_id,
          bike_type_id: selectedBikeTypeId,
          location_id: defaultLocationFor(credit.service_id, selectedLocationId),
        },
      ];
      setSessions(next);
      goToSession(0, next);
      setStep('datetime');
      return;
    }
    if (selectedPackage ? packageSessionServices.length === 0 : !selectedServiceId) return;
    // The sessions that have to be scheduled before checkout — a package's
    // min_at_checkout per lesson, or the single lesson being bought. More
    // are added from the date/time step, so this is a starting point rather
    // than the final count. Times already chosen are kept when coming back;
    // a lesson's sessions drop any service_id left over from a package the
    // buyer was looking at before, since a lesson order's service is the one
    // picked above, not one stored per session.
    const next: CartSession[] = selectedPackage
      ? packageSessionServices.map((service_id, index) => ({
          ...sessions[index],
          service_id,
          bike_type_id: selectedBikeTypeId,
          location_id: defaultLocationFor(service_id, sessions[index]?.location_id || selectedLocationId),
        }))
      : (sessions.length > 0 ? sessions : [{}]).map(({ provider_id, location_id, starts_at, ends_at, riders }) => ({
          provider_id,
          bike_type_id: selectedBikeTypeId,
          location_id: defaultLocationFor(selectedServiceId, location_id || selectedLocationId),
          starts_at,
          ends_at,
          riders,
        }));
    setSessions(next);
    goToSession(0, next);
    setStep('datetime');
  }

  // Where a lesson can be taught by this coach on the chosen bike type: the
  // same intersection the selection step does (service_locations ∩
  // provider_locations), but for one session's lesson rather than the booking
  // as a whole. The per-session Location dropdown offers exactly this, so an
  // override can never name somewhere the coach doesn't go or the lesson
  // isn't taught.
  function locationsForService(serviceId: string) {
    return allLocations.filter(
      (l) =>
        serviceLocationLinks.some((x) => x.location_id === l.id && x.service_id === serviceId) &&
        (!coachId || coachLocationLinks.some((x) => x.location_id === l.id && x.provider_id === coachId)),
    );
  }

  // A session starts where the booking already is — the location picked on
  // the selection step, or the one the session before it uses — provided
  // this lesson is actually taught there. Otherwise it starts unset and
  // asks, unless there's only one possibility, which selects itself (the
  // same rule the selection step's dropdowns follow).
  function defaultLocationFor(serviceId: string, preferred?: string) {
    const options = locationsForService(serviceId);
    if (preferred && options.some((l) => l.id === preferred)) return preferred;
    return options.length === 1 ? options[0].id : '';
  }

  // Each session carries its own location, so a package or a run of lessons
  // can move around the map instead of being pinned to wherever the first
  // one was booked.
  const sessionLocations = useMemo(
    () => locationsForService(sessionServiceId(sessionIndex)),
    [allLocations, serviceLocationLinks, coachLocationLinks, coachId, sessions, sessionIndex, selectedServiceId],
  );
  const sessionLocationId = sessions[sessionIndex]?.location_id ?? '';

  // A coach can only be at one location, on one bike type, on a given day
  // (get_day_lock). The availability functions apply that to the cart's
  // other sessions as well as saved bookings, and the database refuses a
  // booking that breaks it; days the rest of this booking has claimed for
  // somewhere else, or another bike, are also closed off here so the
  // calendar says so up front.
  const daysHeldElsewhere = useMemo(() => {
    const held = new Set<string>();
    sessions.forEach((session, index) => {
      if (index === sessionIndex || !session.starts_at || !session.location_id) return;
      if (session.provider_id && session.provider_id !== coachId) return;
      const sameBike = !session.bike_type_id || !selectedBikeTypeId || session.bike_type_id === selectedBikeTypeId;
      if (session.location_id === sessionLocationId && sameBike) return;
      held.add(dateInTimeZone(session.starts_at, coachTimezone));
    });
    return held;
  }, [sessions, sessionIndex, sessionLocationId, selectedBikeTypeId, coachId, coachTimezone]);

  const selectableDays = useMemo(
    () => monthDays.map((day) => ({ ...day, hasAvailability: day.hasAvailability && !daysHeldElsewhere.has(day.date) })),
    [monthDays, daysHeldElsewhere],
  );
  const someDaysHeldElsewhere = selectableDays.some((day, i) => monthDays[i]?.hasAvailability && !day.hasAvailability);

  // Changing where a session happens invalidates the day and time picked for
  // it — availability is worked out per location — so both are cleared and
  // the calendar reloads for the new place.
  function setSessionLocation(locationId: string) {
    setSessions((prev) =>
      prev.map((session, i) =>
        i === sessionIndex ? { ...session, location_id: locationId, starts_at: undefined, ends_at: undefined } : session,
      ),
    );
    setDate('');
    setSelectedSlot(undefined);
    setSlots([]);
    setMonthDays([]);
  }

  // Every other session in the cart that has a time. They aren't saved yet,
  // so the availability functions are sent them: one with this coach counts
  // as a booking (duration plus buffer, back to back, one location and bike a day).
  // One with another coach doesn't block the time, since its riders may
  // differ; checkout refuses the same rider in two overlapping sessions.
  const otherSessions = useMemo(
    () =>
      sessions
        .filter(
          (session, index) =>
            index !== sessionIndex && session.starts_at && session.ends_at && session.location_id,
        )
        .map((session) => ({
          provider_id: session.provider_id,
          starts_at: session.starts_at!,
          ends_at: session.ends_at!,
          location_id: session.location_id!,
          bike_type_id: session.bike_type_id,
        })),
    [sessions, sessionIndex],
  );
  // A stable key, so effects re-fetch only when the sessions really change.
  const otherSessionsKey = JSON.stringify(otherSessions);

  // Which calendar day an already-chosen slot sits on is a question only
  // the coach's timezone can answer, and that arrives with the reference
  // data — after a reopened booking has restored its slot. So the calendar
  // is pointed at that day here rather than at restore time. Guarded on an
  // empty date so it only ever seeds, never overrides a real choice.
  useEffect(() => {
    if (!referenceLoaded || !selectedSlot || date) return;
    setDate(dateInTimeZone(selectedSlot.start, coachTimezone));
    setViewMonth(monthInTimeZone(selectedSlot.start, coachTimezone));
  }, [referenceLoaded, selectedSlot, date, coachTimezone]);

  // The calendar opens on the current month WHERE THE COACH IS. Late in the
  // evening out west that isn't the browser's month, and the days the
  // calendar offers are the coach's days — so opening on the customer's
  // month could show a month with nothing bookable in it.
  useEffect(() => {
    if (step !== 'datetime' || date || selectedSlot || !coachId) return;
    setViewMonth(todayInTimeZone(coachTimezone).slice(0, 7));
  }, [step, date, selectedSlot, coachId, coachTimezone]);

  // Fetches the whole month's availability (color-codes the calendar) —
  // separate from selectDate below, which fetches one specific day's real
  // time slots once a date is actually clicked. Re-runs whenever the
  // visible month changes or the coach/service/location selection changes
  // (shouldn't happen once on this step, but cheap to keep correct if it
  // ever does).
  useEffect(() => {
    const serviceId = sessionServiceId(sessionIndex);
    if (step !== 'datetime' || !serviceId || !coachId || !sessionLocationId) return;
    setMonthLoading(true);
    supabase.functions
      .invoke('get-month-availability', {
        body: {
          service_id: serviceId,
          provider_id: coachId,
          location_id: sessionLocationId,
          bike_type_id: selectedBikeTypeId,
          month: viewMonth,
          pending_sessions: otherSessions,
        },
      })
      .then(({ data }) => {
        setMonthDays(data?.days ?? []);
        setMonthLoading(false);
      });
  }, [step, viewMonth, selectedServiceId, coachId, sessionLocationId, selectedBikeTypeId, sessionIndex, otherSessionsKey]);

  async function loadSlots(forDate: string) {
    const { data } = await supabase.functions.invoke('get-availability', {
      body: {
        service_id: sessionServiceId(sessionIndex),
        provider_id: coachId,
        date: forDate,
        location_id: sessionLocationId,
        bike_type_id: selectedBikeTypeId,
        pending_sessions: otherSessions,
      },
    });
    setSlots(data?.slots ?? []);
  }

  async function selectDate(newDate: string) {
    setDate(newDate);
    setSelectedSlot(undefined);
    setSessionTime(undefined);
    await loadSlots(newDate);
  }

  // A time is written into the session the moment it's picked, so from then
  // on it's reserved against every other session in the cart, whichever way
  // the buyer moves between them.
  function selectSlot(slot: Slot) {
    setSelectedSlot(slot);
    setSessionTime(slot);
  }

  function setSessionTime(slot: Slot | undefined) {
    setSessions((prev) =>
      prev.map((session, i) =>
        i === sessionIndex
          ? slot
            ? { ...session, provider_id: coachId, location_id: slot.location_id, starts_at: slot.start, ends_at: slot.end }
            : { ...session, starts_at: undefined, ends_at: undefined }
          : session,
      ),
    );
  }

  // Coming back to Select Date/Time with a date already chosen (the step
  // bar, Back, or a reopened booking) shows that day's times again, keeping
  // the chosen time.
  useEffect(() => {
    if (step === 'datetime' && date && sessionServiceId(sessionIndex) && coachId && sessionLocationId) loadSlots(date);
  }, [step, sessionIndex]);

  // The step bar: a finished step of the booking itself opens that step.
  function goToStep(target: WizardStepKey) {
    const order = WIZARD_STEPS.map((s) => s.key);
    if (target === 'cart' || target === 'checkout') return;
    if (order.indexOf(target) < order.indexOf(step)) setStep(target);
  }

  // Saves the session just scheduled, then moves to the next one or on to
  // Your Information once they're all booked.
  function proceedFromDatetime() {
    const next = withChosenSlot();
    if (!next) return;
    setSessions(next);
    if (sessionIndex + 1 < next.length) {
      goToSession(sessionIndex + 1, next);
      window.scrollTo(0, 0);
      return;
    }
    setStep('buyer');
  }

  // Moves to a session at `index`, showing its day and time again if it
  // already has one. Shared by every hop between sessions.
  function goToSession(index: number, list: CartSession[]) {
    const target = list[index];
    setSessionIndex(index);
    setDate(target?.starts_at ? dateInTimeZone(target.starts_at, coachTimezone) : '');
    setSelectedSlot(
      target?.starts_at ? { start: target.starts_at, end: target.ends_at!, location_id: target.location_id! } : undefined,
    );
    setSlots([]);
  }

  // Adds the session being booked now to the list. Returns undefined when
  // there's nothing valid to add, so callers can just bail.
  function withChosenSlot(): CartSession[] | undefined {
    if (!selectedSlot || !sessionServiceId(sessionIndex) || !coachId || !sessionLocationId) return;
    const next = [...sessions];
    next[sessionIndex] = {
      ...next[sessionIndex],
      provider_id: coachId,
      location_id: sessionLocationId,
      bike_type_id: selectedBikeTypeId,
      starts_at: selectedSlot.start,
      ends_at: selectedSlot.end,
    };
    return next;
  }

  // "Book another session": keeps this one and starts a further session
  // beyond the required minimum, rather than moving on to checkout. A
  // package names which of its lessons the new session is for; buying a
  // lesson outright, every session is that same lesson.
  function bookAnotherSession(serviceId?: string) {
    const next = withChosenSlot();
    if (!next || !canAddSession) return;
    next.push({
      ...(serviceId ? { service_id: serviceId } : {}),
      bike_type_id: selectedBikeTypeId,
      location_id: defaultLocationFor(serviceId ?? sessionServiceId(sessionIndex), sessionLocationId || selectedLocationId),
    });
    setSessions(next);
    goToSession(next.length - 1, next);
    window.scrollTo(0, 0);
  }

  // Drops an optional session — one added past the required minimum. The
  // required ones can't be removed; they're what checkout insists on.
  function removeSession() {
    if (sessionIndex < requiredSessionCount) return;
    const next = sessions.filter((_, i) => i !== sessionIndex);
    setSessions(next);
    setSessionRiders((prev) => prev.filter((_, i) => i !== sessionIndex));
    goToSession(Math.min(sessionIndex, next.length - 1), next);
  }

  // Back from session 2 or later returns to the previous session.
  function backFromDatetime() {
    // Backing out of an optional session that was never scheduled undoes
    // "Book another session", rather than leaving a blank session in the
    // middle of the booking for the buyer to trip over later.
    if (sessionIndex >= requiredSessionCount && !sessions[sessionIndex]?.starts_at) {
      removeSession();
      return;
    }
    if (sessionIndex === 0) {
      setStep('selection');
      return;
    }
    goToSession(sessionIndex - 1, sessions);
  }

  function proceedToRiders() {
    if (!buyerValid) return;
    setStep('riders');
  }

  // Switching modes resets Rider 1 to match the new mode — auto-filled
  // from the buyer for "self", or a clean blank entry for "other" (so a
  // leftover copy of the buyer's own info can't accidentally get
  // submitted as if it were someone else's).
  function selectRidingMode(mode: RidingMode) {
    setRidingMode(mode);
    setRiders((prev) => [
      mode === 'self'
        ? { name: buyer.name, email: buyer.email, phone: buyer.phone, is_minor: false }
        : { ...BLANK_RIDER },
      ...prev.slice(1),
    ]);
  }

  // Whose forms are being asked about. The required forms name the
  // organization being released and are written in its words, so the only
  // ones that count here are those of the organization teaching what is in
  // the cart — a waiver signed for somebody else does not cover this lesson.
  const formsOrganizationId =
    allCoaches.find((c) => c.id === sessions[0]?.provider_id)?.organization_id ??
    selectedPackage?.organization_id ??
    null;

  // Checks the BUYER's own status on each required form using the same
  // has_valid_form RPC the /required-forms status page itself uses. Only
  // meaningful when riding solo — this deliberately checks the buyer's
  // name/email, not any other rider's, since the buyer IS the rider in that
  // case.
  async function checkRequiredForms() {
    if (!formsOrganizationId) {
      setRequiredForms(null);
      return;
    }
    const forms = (await fetchCurrentFormTexts(formsOrganizationId, 'required')).filter((f) => f.validity !== 'per_order');
    setRequiredForms(forms.map((f) => ({ slug: f.slug, name: f.form_name, complete: null })));
    const results = await Promise.all(
      forms.map((f) =>
        supabase.rpc('has_valid_form', {
          p_name: buyer.name,
          p_email: buyer.email,
          p_form_slug: f.slug,
          p_organization_id: formsOrganizationId,
        }),
      ),
    );
    setRequiredForms(forms.map((f, i) => ({ slug: f.slug, name: f.form_name, complete: !!results[i].data })));
  }

  // Runs the check as soon as "I'll be riding" is selected — shown before
  // the rider-details section, per how this step is laid out below.
  // Buying for someone else never triggers this at all.
  useEffect(() => {
    if (ridingMode === 'self' && buyer.email && buyer.name) {
      checkRequiredForms();
    }
  }, [ridingMode, buyer.email, buyer.name, formsOrganizationId]);

  // Listens for the postMessage RequiredForms.tsx sends its opener
  // immediately upon a successful submission — this is what makes status
  // refresh automatically the instant a form is actually completed,
  // rather than requiring the manual "Recheck status" button or waiting
  // for the popup to close. Origin-checked, matching what the sender
  // used (window.location.origin on both ends, since this is same-origin).
  useEffect(() => {
    function handleMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type === 'required-form-submitted') {
        checkRequiredForms();
      }
    }
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [buyer.email, buyer.name]);

  // Opens the form in a real popup window (not just a new tab) and, as a
  // fallback safety net alongside the postMessage listener above, also
  // rechecks status when the popup closes — covers the rare case where
  // postMessage doesn't fire for some reason but the person did complete
  // the form before closing the window.
  //
  // Uses /required-forms-popup (a route deliberately outside the main
  // Layout — no header/footer, just the form) rather than /required-forms
  // itself, and passes the buyer's own name/email for prefill — this page
  // already knows exactly who's filling this out, so there's no reason
  // to make them retype it.
  function openRequiredFormPopup(formSlug: string) {
    // ?org= so the popup signs the document of the organization teaching
    // this lesson, not whichever one the site belongs to.
    const url =
      `/required-forms-popup?form=${formSlug}&name=${encodeURIComponent(buyer.name)}` +
      `&email=${encodeURIComponent(buyer.email)}` +
      (formsOrganizationId ? `&org=${encodeURIComponent(formsOrganizationId)}` : '');
    const popup = window.open(url, 'required-form-popup', 'width=600,height=800');
    if (!popup) return;
    const interval = setInterval(() => {
      if (popup.closed) {
        clearInterval(interval);
        checkRequiredForms();
      }
    }, 500);
  }

  function addRider() {
    if (riders.length >= maxRiders) return;
    setRiders([...riders, { ...BLANK_RIDER }]);
  }

  // One more rider than the lesson takes. The row is added here, but what
  // happens to it is the coach's call: checkout books the riders that fit and
  // turns the rest into requests, so this costs nothing now and the extra
  // rider is not on the lesson until their coach approves and the seat is
  // paid for. Only for a plain lesson — a package's sessions and a package
  // credit have no seat to sell.
  const canRequestExtraSeat = !selectedPackage && !credit && riders.length < maxRiders + MAX_EXTRA_RIDERS;

  function requestExtraRider() {
    if (!canRequestExtraSeat) return;
    setRiders([...riders, { ...BLANK_RIDER }]);
  }

  function removeRider(index: number) {
    setRiders(riders.filter((_, i) => i !== index));
  }

  function updateRiderField(index: number, field: keyof Rider, value: string) {
    const next = [...riders];
    next[index] = { ...next[index], [field]: value };
    setRiders(next);
  }

  async function bookWithCredit() {
    if (!credit || !sessions[0]) return;
    setBooking(true);
    setCreditError(undefined);
    const { data, error } = await supabase.functions.invoke('checkout', {
      body: {
        action: 'redeem',
        item_id: credit.item_id,
        session: sessions[0],
        riders: ridersFor(0),
        buyer,
      },
    });
    setBooking(false);
    if (error) {
      setCreditError(await getFunctionErrorMessage(error, "That session couldn't be booked"));
      return;
    }
    clearCart();
    navigate(`/confirmation/${data.order_id}?credit=1`);
  }

  function proceedToBuyer() {
    if (!buying || !coachId) return;
    setStep('buyer');
  }

  function proceedToCart() {
    if (buying) {
      setCart({
        item: { kind: 'service', service_id: selectedServiceId, provider_id: coachId, quantity },
        sessions: [],
        riders: [],
        buyer: { name: buyer.name.trim(), email: buyer.email.trim(), phone: buyer.phone.trim() },
        booking_search: location.search,
      });
      navigate(location.pathname + location.search, { replace: true, state: RESUME_BOOKING_STATE });
      navigate('/cart');
      return;
    }
    setCart({
      item: selectedPackage
        ? { kind: 'package', package_id: selectedPackage.id }
        : { kind: 'lesson', service_id: selectedServiceId, quantity: sessions.length },
      sessions:
        ridersMode === 'per-session'
          ? sessions.map((session, index) => ({ ...session, riders: sessionRiders[index] ?? [] }))
          : sessions,
      buyer,
      riders,
      booking_search: location.search,
    });
    // Mark this history entry as resumable first, so browser Back from
    // Cart returns to this booking instead of starting a fresh one.
    navigate(location.pathname + location.search, { replace: true, state: RESUME_BOOKING_STATE });
    navigate('/cart');
  }

  // The buyer's own details — when riding yourself these are Rider 1.
  const buyerValid = !!buyer.name.trim() && isAddress(buyer.email);
  // Every rider needs a name and a valid email (their required forms link
  // goes there). Riding yourself, Rider 1 is the buyer, already validated on
  // the previous step. Rider 1 can be edited but never removed; every other
  // rider can be removed.
  const riderValid = (r: Rider, i: number) =>
    (i === 0 && ridingMode === 'self') || (r.name.trim() && isAddress(r.email));
  const invalidRiderIndex = riders.findIndex((r, i) => !riderValid(r, i));
  const perSessionValid =
    sessions.length > 0 &&
    sessions.every((_, index) => {
      const list = sessionRiders[index] ?? [];
      return list.length > 0 && list.length <= sessionMaxRiders(index) && list.every(riderValid);
    });
  const ridersValid = ridersMode === 'per-session' ? perSessionValid : invalidRiderIndex === -1;
  // "Buying for someone else" never gates on required-forms status at
  // all — that's only meaningful when the buyer IS the rider. Riding solo
  // requires EVERY required form complete before checkout can proceed; adding more
  // riders (2nd, 3rd...) stays fully available regardless — this only
  // blocks the final "Add to Cart" button, not the rest of the page.
  const requiredFormsOk = ridingMode !== 'self' || (!!requiredForms && requiredForms.every((f) => f.complete === true));
  const canSubmit =
    !!ridingMode && ridersValid && requiredFormsOk && (ridersMode === 'per-session' || riders.length > 0);

  // Who provides the service, by its provider type: Coach, Painter. With no
  // service chosen yet, the one type every offered service shares, if they
  // do.
  const offeredTypes = [...new Set(availableServices.map((s) => s.provider_type ?? 'Provider'))];
  const providerLabel =
    (credit || selectedPackage ? 'Coach' : null) ??
    selectedService?.provider_type ??
    (offeredTypes.length === 1 ? offeredTypes[0] : 'Provider');
  // Bike type and location are for scheduling, so they're hidden when
  // nothing on offer is scheduled.
  const schedulingShown = !buying && (!!credit || !!selectedPackage || availableServices.some((s) => s.scheduled));
  // A person who works for two organizations has a record in each: the
  // organization tells their two entries apart.
  const providerOptionLabel = (c: Coach) =>
    availableCoaches.filter((x) => x.name === c.name).length > 1 && c.organization_id
      ? `${c.name} — ${organizationNames.get(c.organization_id) ?? ''}`
      : c.name;
  const serviceOptionLabel = (s: Service) =>
    `${s.name}${s.scheduled ? ` — ${s.duration_minutes} min` : ''}${priceLabel(s.id) && ` · ${priceLabel(s.id)}`}`;
  // The Service dropdown groups by service category (Lessons, Custom
  // Painting), with packages last; one group needs no heading.
  const serviceGroups = [...new Set(availableServices.map((s) => s.group_name))];

  return (
    <BookingWizard current={step} onStepClick={goToStep} scheduled={!buying}>
    <div className="max-w-2xl">
      {step === 'selection' && (
        <div>
          {organizationFilter && organizationNames.get(organizationFilter) && (
            <p className="text-sm uppercase tracking-wide text-brand-gold mb-1">{organizationNames.get(organizationFilter)}</p>
          )}
          <h1 className="text-xl font-semibold mb-4">
            {credit ? 'Select Coach/Bike Type/Location' : 'Choose a Service'}
          </h1>
          {!credit &&
            presetOffers.map((o) => (
              <p key={`${o.provider_id}:${o.service_id}`} className="text-sm mb-4">
                {o.provider_name} also offers {o.service_name} with {o.organization_name}.{' '}
                <Link to={`/booking?provider=${o.provider_id}&service=${o.service_id}`} className="underline text-brand-gold">
                  Buy Now
                </Link>
              </p>
            ))}
          {credit ? (
            <div className="border border-brand-gold rounded px-4 py-3 mb-4 text-sm">
              <p className="font-display font-extrabold text-brand-gold">{credit.package_name}</p>
              <p>
                Scheduling {credit.service_name} — {credit.remaining}{' '}
                {credit.remaining === 1 ? 'session' : 'sessions'} left to book, at no extra cost.
              </p>
              {credit.expires_at && (
                <p className="text-brand-cream-muted">
                  Use by{' '}
                  {new Date(credit.expires_at).toLocaleDateString(undefined, {
                    month: 'long',
                    day: 'numeric',
                    year: 'numeric',
                  })}
                  .
                </p>
              )}
            </div>
          ) : (
            <p className="text-sm text-gray-500 mb-4">
              Pick any of these in any order — the others narrow down to only valid combinations.
            </p>
          )}
          {creditError && (
            <p className="text-sm text-red-400 mb-4" role="alert">
              {creditError}
            </p>
          )}

          <div className="grid gap-4 mb-6">
            <label className="grid gap-1 min-w-0">
              <span className="text-sm font-medium">{providerLabel}</span>
              <select
                className="border rounded px-3 py-2 w-full min-w-0"
                value={coachId}
                onChange={(e) => setCoachId(e.target.value)}
              >
                <option value="">Any {providerLabel.toLowerCase()}</option>
                {availableCoaches.map((c) => (
                  <option key={c.id} value={c.id}>
                    {providerOptionLabel(c)}
                  </option>
                ))}
              </select>
            </label>

            <label className={`grid gap-1 min-w-0 ${credit ? 'hidden' : ''}`}>
              <span className="text-sm font-medium">Service</span>
              <select
                className="border rounded px-3 py-2 w-full min-w-0"
                value={packageId ? `package:${packageId}` : selectedServiceId}
                onChange={(e) => {
                  const value = e.target.value;
                  if (value.startsWith('package:')) {
                    setPackageId(value.slice('package:'.length));
                    setSelectedServiceId('');
                  } else {
                    setPackageId('');
                    setSelectedServiceId(value);
                  }
                }}
              >
                <option value="">Any service</option>
                {availablePackages.length > 0 || serviceGroups.length > 1 ? (
                  <>
                    {serviceGroups.map((group) => (
                      <optgroup key={group} label={group}>
                        {availableServices
                          .filter((s) => s.group_name === group)
                          .map((s) => (
                            <option key={s.id} value={s.id}>
                              {serviceOptionLabel(s)}
                            </option>
                          ))}
                      </optgroup>
                    ))}
                    {availablePackages.length > 0 && (
                      <optgroup label="Packages">
                        {availablePackages.map((p) => (
                          <option key={p.id} value={`package:${p.id}`}>
                            {p.name} — {formatMoney(p.price_cents)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </>
                ) : (
                  availableServices.map((s) => (
                    <option key={s.id} value={s.id}>
                      {serviceOptionLabel(s)}
                    </option>
                  ))
                )}
              </select>
              {buying && selectedService?.description && (
                <span className="text-xs text-brand-cream-muted whitespace-pre-line">{selectedService.description}</span>
              )}
              {selectedPackage && (
                <span className="text-xs text-brand-cream-muted">
                  {selectedPackage.lessons
                    .map((lesson) => {
                      const name = allServices.find((x) => x.id === lesson.service_id)?.name ?? 'Lesson';
                      return `${lesson.quantity} × ${name}${
                        lesson.min_at_checkout > 0 ? ` (book ${lesson.min_at_checkout} now)` : ' (book later)'
                      }`;
                    })
                    .join(' · ')}
                  {selectedPackage.description && <span className="block">{selectedPackage.description}</span>}
                </span>
              )}
            </label>
            {selectedPackage && !user && (
              <p className="text-sm border border-brand-gold rounded px-3 py-2">
                Packages are booked to your account, so you'll need to{' '}
                <Link
                  to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`}
                  className="text-brand-gold underline"
                >
                  sign in
                </Link>{' '}
                first. The rest of your package is scheduled later from My Lessons.
              </p>
            )}

            {buying && (
              <label className="grid gap-1 min-w-0 max-w-[10rem]">
                <span className="text-sm font-medium">Quantity</span>
                <select
                  className="border rounded px-3 py-2 w-full min-w-0"
                  value={quantity}
                  onChange={(e) => setQuantity(Number(e.target.value))}
                >
                  {Array.from({ length: MAX_SESSIONS_PER_ORDER }, (_, i) => i + 1).map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {schedulingShown && (
            <>
            <label className="grid gap-1 min-w-0">
              <span className="text-sm font-medium">Bike type</span>
              <select
                className="border rounded px-3 py-2 w-full min-w-0"
                value={selectedBikeTypeId}
                onChange={(e) => setSelectedBikeTypeId(e.target.value)}
              >
                <option value="">Any bike type</option>
                {availableBikeTypes.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
              {sessions.length > 1 || selectedPackage ? (
                <span className="text-xs text-brand-cream-muted">Every session in this booking is on this bike.</span>
              ) : null}
            </label>

            <label className="grid gap-1 min-w-0">
              <span className="text-sm font-medium">Location</span>
              <select
                className="border rounded px-3 py-2 w-full min-w-0"
                value={selectedLocationId}
                onChange={(e) => setSelectedLocationId(e.target.value)}
              >
                <option value="">Any location</option>
                {availableLocations.map((l) => (
                  <option key={l.id} value={l.id}>
                    {locationOptionLabel(l)}
                  </option>
                ))}
              </select>
              <span className="text-xs text-brand-cream-muted">
                Where your sessions start out — each one can be moved somewhere else on the next step.
              </span>
            </label>
            </>
            )}
          </div>

          {selectedPackage ? (
            <p className="text-sm text-brand-cream-muted mb-4">
              You'll schedule at least {packageSessionServices.length}{' '}
              {packageSessionServices.length === 1 ? 'session' : 'sessions'} now with this coach, and can book as much
              of the rest of the package as you like while you're here. Anything left over is scheduled later,
              whenever suits you.
            </p>
          ) : (
            !credit && schedulingShown && (
              <p className="text-sm text-brand-cream-muted mb-4">
                You'll pick a date and time next, and can add more sessions from there — up to{' '}
                {MAX_SESSIONS_PER_ORDER} in one booking. Each one is booked separately, with its own date and time.
              </p>
            )
          )}

          {buying ? (
            <button
              className="px-4 py-2 bg-brand-gold text-brand-black font-display font-extrabold rounded hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
              disabled={!coachId}
              onClick={proceedToBuyer}
            >
              Next: Your Information
            </button>
          ) : (
            <button
              className="px-4 py-2 bg-brand-gold text-brand-black font-display font-extrabold rounded hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
              disabled={
                !coachId ||
                !selectedLocationId ||
                !selectedBikeTypeId ||
                (credit ? false : selectedPackage ? !user || packageSessionServices.length === 0 : !selectedServiceId)
              }
              onClick={proceedToDatetime}
            >
              Next: Select Date/Time
            </button>
          )}
        </div>
      )}

      {step === 'datetime' && (
        <div>
          <button
            type="button"
            className="text-sm text-brand-cream-muted hover:text-brand-gold mb-3"
            onClick={backFromDatetime}
          >
            ← Back
          </button>
          <h1 className="text-xl font-semibold mb-1">Select Date/Time</h1>
          {(sessions.length > 1 || stillRequiredAfterThis > 0) && (
            <p className="text-sm text-brand-cream-muted mb-4">
              Session {sessionIndex + 1}
              {stillRequiredAfterThis > 0 &&
                ` · ${stillRequiredAfterThis} more to schedule before checkout`}
              {alreadyScheduled.length > 0 && ` · already booked: ${alreadyScheduled.join(', ')}`}
            </p>
          )}

          {/* Where this one session happens. The selection step's location
              is only the starting point — each session can be somewhere
              else, narrowed to where this coach teaches this lesson. */}
          {sessionLocations.length === 0 ? (
            <p className="text-sm text-red-400 mb-4" role="alert">
              This coach doesn't teach this lesson on this bike type at any location. Go back and pick a different
              combination.
            </p>
          ) : (
            <label className="grid gap-1 max-w-sm mb-4 min-w-0">
              <span className="text-sm font-medium">Location</span>
              <select
                className="border rounded px-3 py-2 w-full min-w-0"
                value={sessionLocationId}
                onChange={(e) => setSessionLocation(e.target.value)}
              >
                <option value="">Choose a location</option>
                {sessionLocations.map((l) => (
                  <option key={l.id} value={l.id}>
                    {locationOptionLabel(l)}
                  </option>
                ))}
              </select>
              {sessions.length > 1 && (
                <span className="text-xs text-brand-cream-muted">
                  Each session can be at a different location.
                </span>
              )}
            </label>
          )}

          {sessionLocationId && (
            <div className="max-w-sm mb-6">
              <MonthCalendar
                month={viewMonth}
                onMonthChange={setViewMonth}
                days={selectableDays}
                selectedDate={date}
                onSelectDate={selectDate}
                loading={monthLoading}
              />
              {someDaysHeldElsewhere && (
                <p className="text-xs text-brand-cream-muted mt-2">
                  Some days are closed because another session in this booking is somewhere else, or on another
                  bike, that day — a coach can only be at one location, on one bike type, per day.
                </p>
              )}
            </div>
          )}

          {date && sessionLocationId && (
            <>
              <p className="text-sm text-brand-cream-muted mb-1">
                {formatPlainDate(date, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
              </p>
              {timeZoneLong && (
                <p className="text-xs text-brand-cream-muted mb-2">
                  Times shown in {timeZoneLong} ({timeZoneShort}) — your coach's local time.
                </p>
              )}
              <div className="grid grid-cols-3 gap-2">
                {slots.map((slot) => (
                  <button
                    key={slot.start}
                    className={`border rounded p-2 text-sm ${
                      selectedSlot?.start === slot.start
                        ? 'bg-brand-gold text-brand-black border-brand-gold font-display font-extrabold'
                        : 'border-white/30 hover:border-brand-gold'
                    }`}
                    onClick={() => selectSlot(slot)}
                  >
                    {new Date(slot.start).toLocaleTimeString('en-US', {
                      hour: 'numeric',
                      minute: '2-digit',
                      timeZone: coachTimezone,
                    })}
                  </button>
                ))}
                {slots.length === 0 && (
                  <p className="col-span-3 text-sm text-brand-cream-muted">
                    No time slots available this date.
                  </p>
                )}
              </div>
            </>
          )}

          {/* Once the required sessions are scheduled, booking more is a
              choice rather than the next step — so both are offered side by
              side: keep going, or carry on to checkout. */}
          <div className="mt-6 flex flex-wrap items-center gap-3">
            <button
              className="px-4 py-2 bg-brand-gold text-brand-black font-display font-extrabold rounded hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
              disabled={!selectedSlot || !sessionLocationId}
              onClick={proceedFromDatetime}
            >
              {sessionIndex + 1 < sessions.length
                ? `Next: Session ${sessionIndex + 2}`
                : 'Next: Your Information'}
            </button>
            {isLastSession &&
              canAddSession &&
              (addablePackageLessons.length > 1 ? (
                <div className="w-full">
                  <p className="text-sm text-brand-cream-muted mb-2">Or book another of this package now:</p>
                  <div className="flex flex-wrap gap-2">
                    {addablePackageLessons.map((lesson) => (
                      <button
                        key={lesson.service_id}
                        type="button"
                        className="px-4 py-2 border border-brand-gold text-brand-gold font-display font-extrabold rounded hover:bg-brand-gold/10 disabled:opacity-50 disabled:cursor-not-allowed"
                        disabled={!selectedSlot || !sessionLocationId}
                        onClick={() => bookAnotherSession(lesson.service_id)}
                      >
                        + {lesson.name} ({lesson.remaining} left)
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className="px-4 py-2 border border-brand-gold text-brand-gold font-display font-extrabold rounded hover:bg-brand-gold/10 disabled:opacity-50 disabled:cursor-not-allowed"
                  disabled={!selectedSlot || !sessionLocationId}
                  onClick={() => bookAnotherSession(addablePackageLessons[0]?.service_id)}
                >
                  + Book another session
                </button>
              ))}
          </div>
          {sessionIndex >= requiredSessionCount && (
            <button
              type="button"
              className="mt-3 block text-sm text-brand-cream-muted hover:text-brand-gold"
              onClick={removeSession}
            >
              Remove this session
            </button>
          )}
        </div>
      )}

      {step === 'buyer' && (
        <div>
          <button
            type="button"
            className="text-sm text-brand-cream-muted hover:text-brand-gold mb-3"
            onClick={() => {
              if (buying) {
                setStep('selection');
                return;
              }
              setSessionIndex(Math.max(0, sessions.length - 1));
              setStep('datetime');
            }}
          >
            ← Back
          </button>
          <h1 className="text-xl font-semibold mb-4">Your Information</h1>
          <div className="grid gap-3 mb-6">
            <input
              className="border rounded px-3 py-2 w-full min-w-0"
              placeholder="Name"
              value={buyer.name}
              onChange={(e) => setBuyer({ ...buyer, name: e.target.value })}
            />
            <input
              className="border rounded px-3 py-2 w-full min-w-0"
              placeholder="Email"
              value={buyer.email}
              onChange={(e) => setBuyer({ ...buyer, email: e.target.value })}
              onBlur={(e) => setBuyer({ ...buyer, email: addressOf(e.target.value) })}
            />
            <input
              className="border rounded px-3 py-2 w-full min-w-0"
              placeholder="Phone"
              value={buyer.phone}
              onChange={(e) => setBuyer({ ...buyer, phone: e.target.value })}
            />
          </div>
          <button
            className="px-4 py-2 bg-brand-gold text-brand-black font-display font-extrabold rounded hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
            disabled={!buyerValid}
            onClick={buying ? proceedToCart : proceedToRiders}
          >
            {buying ? 'Add to Cart' : 'Next: Rider Info'}
          </button>
          {buyer.email.trim() && !isAddress(buyer.email) && (
            <p className="text-sm text-red-600 mt-2">Enter a valid email address.</p>
          )}
        </div>
      )}

      {step === 'riders' && (
        <div>
          <button
            type="button"
            className="text-sm text-brand-cream-muted hover:text-brand-gold mb-3"
            onClick={() => setStep('buyer')}
          >
            ← Back
          </button>
          <h1 className="text-xl font-semibold mb-4">Rider Info</h1>

          <fieldset className="mb-6">
            <legend className="font-medium mb-2">Who's riding?</legend>
            <label className="flex items-center gap-2 mb-1">
              <input
                type="radio"
                name="riding-mode"
                checked={ridingMode === 'self'}
                onChange={() => selectRidingMode('self')}
              />
              I'll be riding
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="riding-mode"
                checked={ridingMode === 'other'}
                onChange={() => selectRidingMode('other')}
              />
              I'm buying for someone else
            </label>
          </fieldset>

          {ridingMode === 'self' && (
            <div className="border rounded-lg p-4 mb-6 bg-gray-50 text-gray-900">
              <p className="font-semibold text-lg mb-3">Required Forms</p>

              {!requiredForms && <p className="text-sm text-gray-500">Checking…</p>}
              {requiredForms?.length === 0 && <p className="text-sm text-gray-500">No forms are needed for this lesson.</p>}
              {requiredForms?.map((form) => (
                <div key={form.slug} className="flex items-center justify-between gap-3 mb-3 last:mb-0">
                  <span>{form.name}</span>
                  {form.complete === null ? (
                    <span className="text-sm text-gray-500">Checking…</span>
                  ) : form.complete ? (
                    <span className="px-4 py-2 bg-green-700 text-white rounded font-medium text-sm">
                      ✓ Completed
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => openRequiredFormPopup(form.slug)}
                      className="px-4 py-2 bg-red-600 text-white rounded font-medium text-sm"
                    >
                      Complete Now
                    </button>
                  )}
                </div>
              ))}

              {requiredForms?.some((f) => f.complete === false) && (
                <button
                  type="button"
                  className="text-sm underline text-gray-500 mt-3"
                  onClick={checkRequiredForms}
                >
                  Recheck status
                </button>
              )}
            </div>
          )}

          {ridingMode && sessions.length > 1 && (
            <fieldset className="mb-6">
              <legend className="font-medium mb-2">Riders for these {sessions.length} lessons</legend>
              <label className="flex items-center gap-2 mb-1">
                <input
                  type="radio"
                  name="riders-mode"
                  checked={ridersMode === 'same'}
                  onChange={() => chooseRidersMode('same')}
                />
                The same riders at every lesson
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="riders-mode"
                  checked={ridersMode === 'per-session'}
                  onChange={() => chooseRidersMode('per-session')}
                />
                Different riders for each lesson
              </label>
              <p className="text-xs text-gray-500 mt-1">
                Either way, you can change any lesson's riders afterwards on Manage Riders.
              </p>
            </fieldset>
          )}

          {ridingMode && ridersMode === 'per-session' && (
            <div className="grid gap-6 mb-6">
              {sessions.map((session, index) => {
                const lessonName = allServices.find((x) => x.id === sessionServiceId(index))?.name ?? 'Lesson';
                const list = sessionRiders[index] ?? [];
                const limit = sessionMaxRiders(index);
                return (
                  <div key={index} className="border rounded-lg p-4">
                    <div className="flex flex-wrap items-baseline justify-between gap-2 mb-2">
                      <h2 className="font-medium">
                        Lesson {index + 1}: {lessonName}
                        {session.starts_at && (
                          <span className="font-normal text-gray-500">
                            {' · '}
                            {new Date(session.starts_at).toLocaleString('en-US', {
                              weekday: 'short',
                              month: 'short',
                              day: 'numeric',
                              hour: 'numeric',
                              minute: '2-digit',
                              timeZone: coachTimezone,
                              timeZoneName: 'short',
                            })}
                          </span>
                        )}
                      </h2>
                      <span className="text-xs text-gray-500">
                        {list.length} of {limit} max
                      </span>
                    </div>
                    {list.map((r, i) => {
                      // Riding yourself: rider 1 is the buyer, captured already.
                      if (i === 0 && ridingMode === 'self') {
                        return (
                          <p key={i} className="text-sm text-gray-500 mb-3">
                            Rider 1: you ({buyer.name || 'your details from the previous step'})
                          </p>
                        );
                      }
                      return (
                        <div key={i} className="grid gap-2 mb-3 sm:grid-cols-3">
                          <input
                            className="border rounded px-3 py-2 w-full min-w-0"
                            placeholder="Rider name (required)"
                            value={r.name}
                            onChange={(e) => updateSessionRider(index, i, 'name', e.target.value)}
                          />
                          <input
                            className="border rounded px-3 py-2 w-full min-w-0"
                            placeholder="Rider email (required)"
                            value={r.email}
                            onChange={(e) => updateSessionRider(index, i, 'email', e.target.value)}
                          />
                          <div className="flex gap-2">
                            <input
                              className="border rounded px-3 py-2 flex-1 min-w-0"
                              placeholder="Rider phone"
                              value={r.phone}
                              onChange={(e) => updateSessionRider(index, i, 'phone', e.target.value)}
                            />
                            {i > 0 && (
                              <button
                                type="button"
                                className="text-sm text-brand-cream-muted hover:text-red-400"
                                onClick={() => removeSessionRider(index, i)}
                              >
                                Remove
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {list.length < limit ? (
                      <button
                        type="button"
                        className="text-sm text-brand-gold hover:underline"
                        onClick={() => addSessionRider(index)}
                      >
                        + Add another rider
                      </button>
                    ) : !selectedPackage && !credit && list.length < limit + MAX_EXTRA_RIDERS ? (
                      <>
                        <button
                          type="button"
                          className="text-sm text-brand-gold hover:underline"
                          onClick={() => requestExtraSessionRider(index)}
                        >
                          + Request additional rider
                          {sessionExtraRiderPriceCents(index) !== null &&
                            ` (${formatMoney(sessionExtraRiderPriceCents(index)!)})`}
                        </button>
                        <p className="text-xs text-gray-500 mt-1">
                          This lesson takes {limit}. Your coach decides whether one more works, and the seat isn't
                          charged for unless they approve it.
                        </p>
                      </>
                    ) : null}
                    {list.length > limit && (
                      <p className="text-xs text-gray-500 mt-1">
                        {list.length - limit === 1 ? 'The last rider is' : `The last ${list.length - limit} riders are`}{' '}
                        a request, not a booking, until your coach approves.
                      </p>
                    )}
                    {list.length === 0 && <p className="text-sm text-red-600">This lesson needs at least one rider.</p>}
                  </div>
                );
              })}
            </div>
          )}

          {ridingMode && ridersMode === 'same' && (
            <>
              <div className="flex items-baseline justify-between mb-2">
                <h2 className="font-medium">Rider Details</h2>
                <span className="text-xs text-gray-500">
                  {riders.length} of {maxRiders} max
                </span>
              </div>

              {riders.map((r, i) => {
                // Rider 1 is the buyer themselves when riding solo — it's
                // already fully captured by the buyer fields on the
                // previous step, so there's nothing left to edit here.
                if (i === 0 && ridingMode === 'self') return null;

                return (
                  <div key={i} className="grid gap-2 mb-3 sm:grid-cols-3">
                    <input
                      className="border rounded px-3 py-2 w-full min-w-0"
                      placeholder="Rider name (required)"
                      value={r.name}
                      onChange={(e) => updateRiderField(i, 'name', e.target.value)}
                    />
                    <input
                      className="border rounded px-3 py-2 w-full min-w-0"
                      placeholder="Rider email (required)"
                      value={r.email}
                      onChange={(e) => updateRiderField(i, 'email', e.target.value)}
                      onBlur={(e) => updateRiderField(i, 'email', addressOf(e.target.value))}
                    />
                    <div className="flex gap-2">
                      <input
                        className="border rounded px-3 py-2 flex-1 min-w-0"
                        placeholder="Rider phone"
                        value={r.phone}
                        onChange={(e) => updateRiderField(i, 'phone', e.target.value)}
                      />
                      {i > 0 && (
                        <button
                          type="button"
                          className="text-sm text-brand-cream-muted hover:text-red-400"
                          onClick={() => removeRider(i)}
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}

              {riders.length < maxRiders ? (
                <button type="button" className="text-sm text-brand-gold hover:underline mb-6" onClick={addRider}>
                  + Add another rider
                </button>
              ) : canRequestExtraSeat ? (
                <div className="mb-6">
                  <button
                    type="button"
                    className="text-sm text-brand-gold hover:underline"
                    onClick={requestExtraRider}
                  >
                    + Request additional rider
                    {extraRiderPriceCents() !== null && ` (${formatMoney(extraRiderPriceCents()!)})`}
                  </button>
                  <p className="text-xs text-gray-500 mt-1">
                    This lesson takes {maxRiders}. Your coach decides whether one more works — book now, and we'll
                    email you either way. The seat isn't charged for unless they approve it.
                  </p>
                </div>
              ) : null}

              {riders.length > maxRiders && (
                <p className="text-xs text-gray-500 mb-6">
                  {riders.length - maxRiders === 1 ? 'The last rider is' : `The last ${riders.length - maxRiders} riders are`}{' '}
                  a request, not a booking, until your coach approves.
                </p>
              )}
            </>
          )}

          <div>
            <button
              className="px-4 py-2 bg-brand-gold text-brand-black font-display font-extrabold rounded hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
              disabled={!canSubmit || booking}
              onClick={credit ? bookWithCredit : proceedToCart}
            >
              {credit ? (booking ? 'Booking…' : 'Book with package credit') : 'Add to Cart'}
            </button>
            {creditError && (
              <p className="text-sm text-red-400 mt-2" role="alert">
                {creditError}
              </p>
            )}
            {ridingMode === 'self' && !requiredFormsOk && (
              <p className="text-sm text-red-600 mt-2">
                Complete the required forms above before continuing.
              </p>
            )}
            {ridingMode && riders.length > 0 && !ridersValid && (
              <p className="text-sm text-red-600 mt-2">
                Rider {invalidRiderIndex + 1} needs a name and a valid email address before continuing.
              </p>
            )}
          </div>
        </div>
      )}
    </div>
    </BookingWizard>
  );
}

// Keyed by history entry: clicking "Book Now" while already on /booking is
// a new navigation (new location.key) and must start over, but React
// Router would otherwise keep the same mounted component and its state.
export default function BookingFlowPage() {
  const location = useLocation();
  return <BookingFlow key={location.key} />;
}
