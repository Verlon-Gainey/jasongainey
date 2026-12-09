import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { FramedContext } from './framed';
import { Link, useSearchParams } from 'react-router-dom';
import PageDocument, { InlineText, RichText } from '../PageDocument';
import { CircleArrowIcon, LeftArrowIcon, RightArrowIcon, UpArrowIcon } from '../icons';
import RequiredForms from '../../pages/RequiredForms';
import { useProviderTypes, useSiteCoaches } from '../../lib/coaches';
import { fetchCurrentFormTexts, type CurrentFormText } from '../../lib/formText';
import { resolveFormsOrganization } from '../../lib/formsOrganization';
import { bookingPath, type BookingPageKey } from '../../lib/serviceCategories';
import {
  hrefOf,
  isMenuGroup,
  isVideo,
  mediaUrl,
  toEntries,
  useGeneratedLists,
  useSiteCoachCards,
  type MenuItemData,
  type SectionData,
  type SiteCoachCard,
} from '../../lib/sitePages';

// One section of a website page (migrations site_pages and section_layouts),
// drawn by its kind and layout. Every kind/layout pair the database allows
// (section_layout_is_valid) has a branch here. The styles are the ones the
// site's original hand-built pages used, now open to any page.

// Typography for a section's text.
const TEXT_CLASS = [
  'text-[0.9375rem] md:text-base leading-[1.65] text-brand-cream-muted',
  '[&_p]:mb-5 [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:mb-5 [&_ul]:space-y-1 [&_li]:mb-1',
  '[&_h3]:font-display [&_h3]:font-extrabold [&_h3]:text-xl [&_h3]:text-white [&_h3]:mb-2',
  '[&_a]:underline [&_a]:text-brand-gold [&_strong]:font-bold [&_strong]:text-white',
  '[&_blockquote]:font-display [&_blockquote]:font-bold [&_blockquote]:italic [&_blockquote]:text-white [&_blockquote]:text-center',
  '[&_blockquote]:text-2xl md:[&_blockquote]:text-[34px] [&_blockquote]:leading-tight [&_blockquote]:my-12 md:[&_blockquote]:my-20 [&_blockquote]:px-4',
].join(' ');

const TITLE_CLASS = 'font-display font-extrabold text-brand-gold leading-none text-4xl md:text-5xl mb-6 whitespace-pre-line';
const HEADLINE_CLASS = 'font-hero text-brand-gold leading-tight whitespace-pre-line';

const BUTTON = 'inline-flex items-center gap-2 px-6 py-3 rounded font-display font-extrabold';
const STYLE_CLASS = {
  button: `${BUTTON} bg-brand-gold text-brand-black hover:opacity-90`,
  light: `${BUTTON} bg-white text-brand-gold hover:opacity-90`,
  link: `${BUTTON} border border-brand-gold text-brand-gold hover:bg-brand-gold hover:text-brand-black`,
};

function Box({ className = '', width = 'max-w-5xl', children }: { className?: string; width?: string; children: ReactNode }) {
  const framed = useContext(FramedContext);
  return <section className={framed ? `py-4 ${className}` : `${width} mx-auto px-6 py-12 ${className}`}>{children}</section>;
}

// organizationId and coachId: whose page it is. A provider's page opens Buy
// Now with that provider selected; another page an organization owns opens
// it with only that organization's services.
export default function Section({
  section,
  organizationId,
  coachId = null,
}: {
  section: SectionData;
  organizationId: string | null;
  coachId?: string | null;
}) {
  switch (section.kind) {
    case 'content':
      return <ContentSection section={section} coachId={coachId} organizationId={organizationId} />;
    case 'navigation':
      return <NavigationSection section={section} coachId={coachId} organizationId={organizationId} />;
    case 'required_forms':
      return (
        <section className="bg-white text-black">
          <SectionHeading section={section} />
          <RequiredForms />
        </section>
      );
    case 'provider_cards':
      return <CoachCardsSection section={section} />;
    case 'document':
      return <DocumentSection section={section} organizationId={organizationId} />;
    case 'booking':
      return <BookingSection section={section} coachId={coachId} organizationId={organizationId} />;
  }
}

function Media({ path, alt, className }: { path: string | null; alt: string | null; className: string }) {
  const url = mediaUrl(path);
  if (!url || !path) return null;
  if (isVideo(path)) return <video src={url} className={className} autoPlay muted loop playsInline aria-label={alt ?? undefined} />;
  return <img src={url} alt={alt ?? ''} className={className} />;
}

function SectionHeading({ section }: { section: SectionData }) {
  if (!section.title && !section.body) return null;
  return (
    <div className="max-w-5xl mx-auto px-6 pt-12">
      {section.title && <h2 className={`${TITLE_CLASS} !text-black`}>{section.title}</h2>}
      <div className="[&_p]:mb-4">
        <RichText text={section.body} />
      </div>
    </div>
  );
}

const ICONS = { left: <LeftArrowIcon />, right: <RightArrowIcon />, up: <UpArrowIcon />, circle: <CircleArrowIcon /> };

// A button's label with its arrow: left/up before it, right/circle after.
function Labelled({ label, icon }: { label: string; icon?: string | null }) {
  const arrow = icon ? ICONS[icon as keyof typeof ICONS] : null;
  const before = icon === 'left' || icon === 'up';
  return (
    <>
      {before && arrow}
      {label}
      {!before && arrow}
    </>
  );
}

// A content section's optional button: settings.cta_label, going to a Buy
// Now list (cta_booking_page) or an address (cta_href).
function CallToAction({
  section,
  coachId,
  organizationId,
  className,
}: {
  section: SectionData;
  coachId: string | null;
  organizationId: string | null;
  className?: string;
}) {
  const { cta_label: label, cta_booking_page: page, cta_href: href, cta_icon: icon } = section.settings;
  if (!label || (!page && !href)) return null;
  const to = page ? bookingPath(page as BookingPageKey, coachId ?? undefined, organizationId) : href!;
  return (
    <ToLink to={to} className={className ?? STYLE_CLASS.button}>
      <Labelled label={label} icon={icon} />
    </ToLink>
  );
}

// A ® or ™ at a large heading's full size dwarfs the name it marks: shown at
// half size, raised like a superscript. In an outlined heading (the video
// hero) its outline is thinned to match.
function TrademarkSymbols({ text, outlined = false }: { text: string; outlined?: boolean }) {
  return (
    <>
      {text.split(/([®™])/).map((part, i) =>
        part === '®' || part === '™' ? (
          <span key={i} className={`text-[0.5em] align-super leading-none${outlined ? ' [-webkit-text-stroke-width:1px]' : ''}`}>
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

// A looping background video: muted (browsers only autoplay muted video),
// and not played at all for visitors who prefer reduced motion, who see the
// still (the section's photo) instead.
function BackgroundVideo({ webm, mp4, poster }: { webm?: string; mp4?: string; poster: string | null }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [play, setPlay] = useState(() => !window.matchMedia(REDUCED_MOTION_QUERY).matches);
  useEffect(() => {
    const query = window.matchMedia(REDUCED_MOTION_QUERY);
    const update = () => setPlay(!query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    video.muted = true;
    video.play().catch(() => {});
  }, [play]);
  if (!play || (!webm && !mp4)) return null;
  return (
    <video
      ref={ref}
      className="absolute inset-0 h-full w-full object-cover"
      poster={poster ?? undefined}
      autoPlay
      muted
      loop
      playsInline
      preload="auto"
      aria-hidden="true"
    >
      {webm && <source src={mediaUrl(webm)!} type="video/webm" />}
      {mp4 && <source src={mediaUrl(mp4)!} type="video/mp4" />}
    </video>
  );
}

// A YouTube or Vimeo address as the embeddable one.
function embedUrl(url: string | undefined) {
  if (!url) return null;
  const youtube = url.match(/(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?v=|embed\/))([\w-]{6,})/);
  if (youtube) return `https://www.youtube-nocookie.com/embed/${youtube[1]}`;
  const vimeo = url.match(/vimeo\.com\/(?:video\/)?(\d+)/);
  if (vimeo) return `https://player.vimeo.com/video/${vimeo[1]}`;
  return null;
}

// The photo beside a headline, by its shape.
const PHOTO_SHAPE: Record<string, string> = {
  wide: 'md:w-64 h-40 object-cover',
  tall: 'md:w-60 h-96 object-cover object-top',
  square: 'md:w-64 aspect-square object-cover',
  natural: 'md:w-80 h-auto',
};

function ContentSection({
  section,
  coachId,
  organizationId,
}: {
  section: SectionData;
  coachId: string | null;
  organizationId: string | null;
}) {
  const framed = useContext(FramedContext);
  const s = section.settings;
  const text = (
    <div className="min-w-0">
      {section.title && (
        <h2 className={TITLE_CLASS}>
          <TrademarkSymbols text={section.title} />
        </h2>
      )}
      {s.subtitle && (
        <h2 className="font-display font-extrabold text-white leading-tight text-[32px] md:text-[37px] lg:text-5xl -mt-4 mb-4">{s.subtitle}</h2>
      )}
      <div className={TEXT_CLASS}>
        <RichText text={section.body} />
      </div>
      <CallToAction section={section} coachId={coachId} organizationId={organizationId} />
    </div>
  );
  const photo = <Media path={section.media_path} alt={section.media_alt} className="w-full rounded-2xl object-cover" />;

  switch (section.layout) {
    case 'video_hero': {
      const poster = mediaUrl(section.media_path);
      return (
        <section
          className="relative overflow-hidden text-center px-6 py-32 md:py-48 border-b border-white/20 bg-cover bg-center"
          style={poster ? { backgroundImage: `url('${poster}')` } : undefined}
        >
          <BackgroundVideo webm={s.video_webm} mp4={s.video_mp4} poster={poster} />
          <div className="absolute inset-0 bg-gradient-to-b from-black/35 to-black/55" aria-hidden="true" />
          <div className="relative">
            {/* The outlined look is a white stroke over a near-transparent fill. */}
            {section.title && (
              <h1 className="font-hero font-bold uppercase mb-4 text-[40px] leading-[40px] sm:text-[56px] sm:leading-[56px] lg:text-[72px] lg:leading-[72px] tracking-[1px] text-[#FFFFFF61] [-webkit-text-stroke:2px_#FFFFFF]">
                <TrademarkSymbols text={section.title} outlined />
              </h1>
            )}
            <div className="font-hero text-2xl md:text-3xl mb-8 text-white [&_p]:mb-2">
              <RichText text={section.body} />
            </div>
            <CallToAction section={section} coachId={coachId} organizationId={organizationId} className={`${STYLE_CLASS.button} px-8`} />
          </div>
        </section>
      );
    }
    case 'banner': {
      const image = mediaUrl(section.media_path);
      if (s.tall === 'true') {
        return (
          <section
            className="relative flex items-end justify-center overflow-hidden bg-cover bg-center px-4 pb-8 lg:pb-10 h-[300px] md:h-[480px] lg:h-[745px]"
            style={image ? { backgroundImage: `url('${image}')` } : undefined}
          >
            {s.overlay === 'true' && <div className="absolute inset-0 bg-black/40" aria-hidden="true" />}
            <h1 className="relative text-center font-display font-black uppercase leading-none text-white/20 text-[48px] md:text-[74px] lg:text-[128px] lg:leading-[100px]">
              {section.title}
            </h1>
          </section>
        );
      }
      return (
        <section
          className="bg-cover bg-center px-6 py-28 md:py-40 text-center"
          style={image ? { backgroundImage: `linear-gradient(rgba(0,0,0,0.45), rgba(0,0,0,0.45)), url('${image}')` } : undefined}
        >
          <h1 className="font-display font-black uppercase leading-none text-[64px] md:text-[74px] lg:text-[128px] text-white/20">
            {section.title}
          </h1>
          {/* The first line large, any after it smaller. */}
          <div className="font-hero text-white text-lg md:text-[21px] lg:text-[23px] [&_p:first-child]:text-2xl md:[&_p:first-child]:text-[31px] lg:[&_p:first-child]:text-[35px] [&_p:first-child]:leading-tight [&_p]:mt-1 [&_p:first-child]:mt-2">
            <RichText text={section.body} />
          </div>
          <div className="mt-6">
            <CallToAction
              section={section}
              coachId={coachId} organizationId={organizationId}
              className="inline-flex items-center gap-2 px-10 py-4 bg-brand-gold text-white rounded text-lg underline hover:opacity-90"
            />
          </div>
        </section>
      );
    }
    case 'photo_headline': {
      const shape = PHOTO_SHAPE[s.photo ?? 'wide'] ?? PHOTO_SHAPE.wide;
      const large = s.size === 'large' || s.size === 'true';
      return (
        <Box width="max-w-4xl" className="!py-8">
          {s.kicker && <p className="font-display font-extrabold text-brand-gold uppercase tracking-wide mb-4">{s.kicker}</p>}
          <div className="flex flex-col md:flex-row gap-6 md:gap-8 items-center mb-6">
            {mediaUrl(section.media_path) && (
              <img
                src={mediaUrl(section.media_path)!}
                alt={section.media_alt ?? ''}
                className={`w-full max-w-sm rounded-2xl border-2 border-brand-gold flex-shrink-0 ${shape}`}
              />
            )}
            {section.title && (
              <h2
                className={`${HEADLINE_CLASS} text-center md:text-left ${large ? 'text-[39px] md:text-[74px]' : 'text-2xl md:text-3xl'}`}
              >
                <InlineText text={section.title} />
              </h2>
            )}
          </div>
          <div className={TEXT_CLASS}>
            <RichText text={section.body} />
          </div>
          <CallToAction section={section} coachId={coachId} organizationId={organizationId} />
        </Box>
      );
    }
    case 'feature':
      return (
        <Box>
          {section.title && (
            <h1 className="font-display font-extrabold text-brand-gold text-4xl md:text-5xl lg:text-7xl text-left lg:text-center mb-8">
              {section.title}
            </h1>
          )}
          {mediaUrl(section.media_path) && (
            <div className="flex justify-center mb-6">
              <img src={mediaUrl(section.media_path)!} alt={section.media_alt ?? ''} className="w-auto h-auto max-h-72 max-w-full sm:max-w-xs rounded" />
            </div>
          )}
          {s.quote && <p className="font-display italic font-bold text-lg md:text-2xl text-center mb-8">"{s.quote}"</p>}
          <div className={`${TEXT_CLASS} !text-white`}>
            <RichText text={section.body} />
          </div>
          <CallToAction section={section} coachId={coachId} organizationId={organizationId} />
        </Box>
      );
    case 'centered':
      return (
        <Box width="max-w-2xl" className="text-center">
          {section.title && <h2 className="text-xl mb-2 whitespace-pre-line">{section.title}</h2>}
          <div className={TEXT_CLASS}>
            <RichText text={section.body} />
          </div>
          <CallToAction section={section} coachId={coachId} organizationId={organizationId} />
        </Box>
      );
    case 'video_embed': {
      const src = embedUrl(s.embed_url);
      return (
        <Box width="max-w-6xl" className="text-center">
          {src && (
            <div className="aspect-video w-full mb-8">
              <iframe
                src={src}
                title={section.title ?? 'Video'}
                className="w-full h-full"
                loading="lazy"
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                referrerPolicy="strict-origin-when-cross-origin"
                allowFullScreen
              />
            </div>
          )}
          {section.title &&
            (s.link ? (
              <a href={s.link} target="_blank" rel="noopener noreferrer" className={`${HEADLINE_CLASS} text-white underline text-4xl md:text-5xl hover:opacity-80`}>
                {section.title}
              </a>
            ) : (
              <h2 className={`${HEADLINE_CLASS} text-white text-4xl md:text-5xl`}>{section.title}</h2>
            ))}
          <div className={`${TEXT_CLASS} mt-4`}>
            <RichText text={section.body} />
          </div>
        </Box>
      );
    }
    case 'hero':
      return (
        <section>
          <div className="relative flex items-end justify-center overflow-hidden h-[300px] md:h-[480px] lg:h-[640px] bg-white/5">
            <Media path={section.media_path} alt={section.media_alt} className="absolute inset-0 w-full h-full object-cover" />
            <div className="absolute inset-0 bg-black/30" aria-hidden="true" />
            {section.title && (
              <h1 className="relative text-center font-display font-black uppercase leading-none text-white px-4 pb-10 text-[44px] md:text-[74px] lg:text-[110px]">
                {section.title}
              </h1>
            )}
          </div>
          {(section.body || section.settings.cta_label) && (
            <div className={`max-w-5xl mx-auto px-6 py-10 ${TEXT_CLASS}`}>
              <RichText text={section.body} />
              <CallToAction section={section} coachId={coachId} organizationId={organizationId} />
            </div>
          )}
        </section>
      );
    case 'media_left':
    case 'media_right':
      return (
        <Box width="max-w-6xl" className="grid gap-10 md:grid-cols-2 items-center">
          {section.layout === 'media_left' ? (
            <>
              {photo}
              {text}
            </>
          ) : (
            <>
              {text}
              {photo}
            </>
          )}
        </Box>
      );
    case 'media_top':
      return (
        <Box className="grid gap-8">
          {photo}
          {text}
        </Box>
      );
    default:
      return (
        <Box width={framed ? 'max-w-5xl' : 'max-w-6xl'}>
          {section.title && (
            <h2 className="font-display font-extrabold text-brand-gold leading-none text-5xl md:text-[53px] lg:text-7xl mb-4 whitespace-pre-line">
              <TrademarkSymbols text={section.title} />
            </h2>
          )}
          {s.subtitle && (
            <h2 className="font-display font-extrabold text-white leading-tight text-[32px] md:text-[37px] lg:text-5xl mb-4">{s.subtitle}</h2>
          )}
          <div className={TEXT_CLASS}>
            <RichText text={section.body} />
          </div>
          <CallToAction section={section} coachId={coachId} organizationId={organizationId} />
        </Box>
      );
  }
}

function NavigationSection({
  section,
  coachId,
  organizationId,
}: {
  section: SectionData;
  coachId: string | null;
  organizationId: string | null;
}) {
  const lists = useGeneratedLists();
  const items = section.items ?? [];

  if (section.layout === 'logos') {
    return (
      <section className="bg-brand-gold px-6 py-10 text-center">
        {section.title && (
          <h2 className="font-display font-extrabold uppercase tracking-widest text-brand-black text-2xl mb-8">{section.title}</h2>
        )}
        <div className="flex flex-wrap justify-center items-center gap-x-12 gap-y-8">
          {items.map((item, i) => (
            <ItemLink key={i} item={item} className="hover:opacity-80 transition-opacity">
              {mediaUrl(item.media_path) ? (
                <img src={mediaUrl(item.media_path)!} alt={item.label} className="h-auto w-auto max-h-28 max-w-[200px]" />
              ) : (
                <span className="font-display font-extrabold text-brand-black">{item.label}</span>
              )}
            </ItemLink>
          ))}
        </div>
      </section>
    );
  }

  if (section.layout === 'cards') {
    return (
      <Box>
        {section.title && <h2 className={TITLE_CLASS}>{section.title}</h2>}
        <div className={`${TEXT_CLASS} mb-6`}>
          <RichText text={section.body} />
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-6">
          {items.map((item, i) => (
            <ItemLink key={i} item={item} className="text-center hover:opacity-90">
              {mediaUrl(item.media_path) && (
                <img src={mediaUrl(item.media_path)!} alt={item.label} className="w-full aspect-square object-cover rounded mb-2" />
              )}
              <span className="text-white underline">{item.label}</span>
            </ItemLink>
          ))}
        </div>
      </Box>
    );
  }

  // Buttons. A self-building list becomes one button per thing in it.
  const entries = toEntries(items, lists, coachId, organizationId).flatMap((entry) =>
    isMenuGroup(entry)
      ? entry.items.flatMap((child) => ('to' in child ? [{ label: child.label, to: child.to, style: 'link' as const, icon: null }] : []))
      : [entry],
  );
  const center = section.settings.align === 'center';
  return (
    <Box className={center ? 'text-center' : ''}>
      {section.title && <h2 className={TITLE_CLASS}>{section.title}</h2>}
      <div className={`${TEXT_CLASS} mb-4`}>
        <RichText text={section.body} />
      </div>
      <div className={`flex flex-wrap gap-4 ${center ? 'justify-center' : ''}`}>
        {entries.map((entry, i) => (
          <ToLink key={i} to={entry.to} className={STYLE_CLASS[entry.style] ?? STYLE_CLASS.link}>
            <Labelled label={entry.label} icon={entry.icon} />
          </ToLink>
        ))}
      </div>
    </Box>
  );
}

// A link inside the site, or an outside address in a new tab.
function ToLink({ to, className, children }: { to: string; className: string; children: ReactNode }) {
  if (/^(https?:|mailto:)/.test(to)) {
    return (
      <a href={to} className={className} {...(to.startsWith('http') ? { target: '_blank', rel: 'noreferrer' } : {})}>
        {children}
      </a>
    );
  }
  return (
    <Link to={to} className={className}>
      {children}
    </Link>
  );
}

function ItemLink({ item, className, children }: { item: MenuItemData; className: string; children: ReactNode }) {
  const to = hrefOf(item);
  if (!to) return null;
  return (
    <ToLink to={to} className={className}>
      {children}
    </ToLink>
  );
}

// A card per provider on the site — of one provider type when the section
// names one (settings.provider_type_id) — from their page's summary (or its
// first photo and words). Naming a type, the card is that type's page: a
// coach who also paints shows as a painter among painters.
function CoachCardsSection({ section }: { section: SectionData }) {
  const all = useSiteCoaches();
  const cards = useSiteCoachCards();
  const types = useProviderTypes();
  const typeId = (section.settings as { provider_type_id?: string } | null)?.provider_type_id;
  const coaches = typeId ? all?.filter((c) => c.type_ids.includes(typeId)) : all;
  if (!coaches || !cards || !types || coaches.length === 0) return null;
  const solo = coaches.length === 1;
  // "Meet the Coaches" reads "Meet the Coach" when there's one.
  const title =
    section.title && solo
      ? types.reduce((t, type) => t.replace(new RegExp(`\\b${type.name_plural.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`), type.name), section.title)
      : section.title;
  return (
    <Box width="max-w-6xl">
      {title && <h2 className={TITLE_CLASS}>{title}</h2>}
      <div className={`${TEXT_CLASS} mb-6`}>
        <RichText text={section.body} />
      </div>
      <div className={`grid gap-12 ${solo ? '' : 'md:grid-cols-2'}`}>
        {coaches.map((coach) => {
          const card = cards.find((c) => c.id === coach.id);
          const page = typeId ? card?.pages?.find((p) => p.type_id === typeId) : undefined;
          return card ? (
            <CoachCard key={coach.id} card={page ? { ...card, ...page, id: page.provider_id } : card} wide={solo} />
          ) : null;
        })}
      </div>
    </Box>
  );
}

function CoachCard({ card, wide }: { card: SiteCoachCard; wide: boolean }) {
  const photo = mediaUrl(card.photo_path);
  // The first paragraph: an introduction, not the whole story.
  const intro = card.intro?.split(/\n\s*\n/)[0] ?? null;
  const firstName = card.name.split(' ')[0];
  const to = card.has_page ? card.path : null;
  const photoBox = photo ? (
    <img src={photo} alt={card.photo_alt ?? card.name} className="w-full aspect-square object-cover rounded-2xl border-4 border-brand-gold" />
  ) : (
    <div className="w-full aspect-square rounded-2xl border-4 border-brand-gold bg-white/5" aria-hidden="true" />
  );
  return (
    <article className={`flex flex-col gap-6 items-center ${wide ? 'md:flex-row md:items-start' : ''}`}>
      <div className="flex-shrink-0 w-full max-w-xs">{to ? <Link to={to}>{photoBox}</Link> : photoBox}</div>
      <div className={wide ? 'text-center md:text-left' : 'text-center'}>
        <h3 className="font-hero text-brand-gold leading-tight text-3xl md:text-[39px]">
          {to ? (
            <Link to={to} className="hover:opacity-80">
              {card.name}
            </Link>
          ) : (
            card.name
          )}
        </h3>
        {card.tagline && <p className="font-display font-bold text-white mt-1 mb-4">{card.tagline}</p>}
        <div className={`${TEXT_CLASS} mt-4`}>
          <RichText text={intro} />
        </div>
        <div className={`flex flex-wrap items-center gap-6 justify-center ${wide ? 'md:justify-start' : ''}`}>
          <Link
            to={bookingPath('about', card.id)}
            className="inline-flex items-center gap-2 px-10 py-4 bg-brand-gold text-white rounded text-lg underline hover:opacity-90"
          >
            Buy Now <CircleArrowIcon />
          </Link>
          {to && (
            <Link to={to} className={STYLE_CLASS.light}>
              Meet {firstName} <CircleArrowIcon />
            </Link>
          )}
        </div>
      </div>
    </article>
  );
}

// One of an organization's documents (a form with placement 'page'), named
// by the section's settings.document: the page's own organization's, else
// ?org='s, else the site organization's.
function DocumentSection({ section, organizationId }: { section: SectionData; organizationId: string | null }) {
  const [params] = useSearchParams();
  const requestedOrg = organizationId ?? params.get('org');
  const [doc, setDoc] = useState<CurrentFormText | null>();
  const slug = section.settings.document;
  const muted = section.settings.tone === 'muted';

  useEffect(() => {
    let active = true;
    resolveFormsOrganization(requestedOrg)
      .then((organization) => (organization ? fetchCurrentFormTexts(organization.id, 'page') : []))
      .then((pages) => {
        if (active) setDoc(pages.find((p) => p.slug === slug) ?? null);
      });
    return () => {
      active = false;
    };
  }, [slug, requestedOrg]);

  if (!doc) return null;
  // 'muted': gray text with bronze headings (the Cancellation Policy's look).
  const tone = muted
    ? 'text-brand-gray [&_h3]:text-[#AD7E4D] [&_a]:text-black'
    : 'text-black [&_h3]:text-brand-gold [&_a]:text-brand-gold';
  return (
    <section className="bg-white">
      <article
        className={`max-w-[1140px] mx-auto px-5 lg:px-2.5 py-10 lg:py-12 text-[0.9375rem] md:text-base leading-[1.65] ${tone} [&_h3]:font-display [&_h3]:font-extrabold [&_h3]:text-lg lg:[&_h3]:text-2xl [&_h3]:mt-10 [&_h3]:mb-5 [&_p]:mb-6 [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:mb-5 [&_li]:mb-1 [&_a]:underline [&_strong]:font-bold`}
      >
        <h2 className="font-display font-extrabold text-black leading-tight text-[29px] lg:text-5xl">{section.title || doc.title}</h2>
        {doc.subtitle && (
          <p className={`font-display font-extrabold leading-tight text-[28px] lg:text-[40px] ${muted ? 'text-[#AD7E4D]' : 'text-brand-gold'}`}>
            {doc.subtitle}
          </p>
        )}
        <PageDocument text={doc} linkSearch={requestedOrg && !organizationId ? `?org=${encodeURIComponent(requestedOrg)}` : ''} />
      </article>
    </section>
  );
}

function BookingSection({
  section,
  coachId,
  organizationId,
}: {
  section: SectionData;
  coachId: string | null;
  organizationId: string | null;
}) {
  const page: BookingPageKey = section.settings.booking_page || 'menu';
  return (
    <Box className="text-center">
      {section.title && <h2 className={TITLE_CLASS}>{section.title}</h2>}
      <div className={`${TEXT_CLASS} mb-6`}>
        <RichText text={section.body} />
      </div>
      <Link to={bookingPath(page, coachId ?? undefined, organizationId)} className={STYLE_CLASS.button}>
        {section.settings.button_label || 'Buy Now'}
      </Link>
    </Box>
  );
}
