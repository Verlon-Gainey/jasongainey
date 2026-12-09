import { ReactNode } from 'react';

interface Props {
  /** No image: the page opens on its white band, with no banner. */
  bannerImage?: string;
  bannerTitle: string;
  /** Darken the banner photo — the live Cancellation Policy banner has a 40% black overlay. */
  bannerOverlay?: boolean;
  title: string;
  /** The line under the title, e.g. "Effective Date: February 7, 2025". */
  subtitle?: string | null;
  /**
   * 'standard': black text with gold headings and links (Terms, Privacy).
   * 'muted': gray text with bronze headings and black links (Cancellation).
   * Both as on the live pages.
   */
  tone?: 'standard' | 'muted';
  children: ReactNode;
}

const TONES = {
  standard: {
    body: 'text-black [&_h3]:text-brand-gold [&_a]:text-brand-gold',
    accent: 'text-brand-gold',
  },
  muted: {
    body: 'text-brand-gray [&_h3]:text-[#AD7E4D] [&_a]:text-black',
    accent: 'text-[#AD7E4D]',
  },
};

// Typography for the policy body, taken from the live pages' Elementor CSS:
// Mohave 800 section headings (24px desktop), Roboto 16px/1.65 copy, disc
// lists with square nested bullets, underlined links, light rules.
const BODY_CLASS = [
  'text-[0.9375rem] md:text-base leading-[1.65]',
  '[&_h3]:font-display [&_h3]:font-extrabold [&_h3]:text-lg lg:[&_h3]:text-2xl [&_h3]:leading-snug [&_h3]:mt-10 [&_h3]:mb-5',
  '[&_p]:mb-6',
  '[&_ul]:list-disc [&_ul]:pl-5 [&_ul]:mb-5 [&_li]:mb-1 [&_ul_ul]:list-[square] [&_ul_ul]:mt-1 [&_ul_ul]:mb-0',
  '[&_a]:underline [&_strong]:font-bold',
  '[&_hr]:my-6 [&_hr]:border-gray-300',
].join(' ');

// Layout for the website's pages (DocumentPage), rebuilt
// against the live site: a full-width photo banner with the huge 20%-white
// Mohave page name (the header's wizard badge overlays it on desktop — see
// BADGE_OVERLAY_PATHS in App.tsx), then the policy on a white band.
export default function PolicyPage({
  bannerImage,
  bannerTitle,
  bannerOverlay,
  title,
  subtitle,
  tone = 'standard',
  children,
}: Props) {
  const toneClasses = TONES[tone];

  return (
    <div>
      {bannerImage && (
        <section
          className="relative flex items-end justify-center overflow-hidden bg-cover bg-center px-4 pb-8 lg:pb-10 h-[300px] md:h-[480px] lg:h-[745px]"
          style={{ backgroundImage: `url('${bannerImage}')` }}
        >
          {bannerOverlay && <div className="absolute inset-0 bg-black/40" aria-hidden="true" />}
          <h1 className="relative text-center font-display font-black uppercase leading-none text-white/20 text-[48px] md:text-[74px] lg:text-[128px] lg:leading-[100px]">
            {bannerTitle}
          </h1>
        </section>
      )}

      <div className="bg-white">
        <article className={`max-w-[1140px] mx-auto px-5 lg:px-2.5 py-10 lg:py-12 ${toneClasses.body} ${BODY_CLASS}`}>
          <h2 className="font-display font-extrabold text-black leading-tight text-[29px] lg:text-5xl">{title}</h2>
          {subtitle && (
            <p className={`font-display font-extrabold leading-tight text-[28px] lg:text-[40px] ${toneClasses.accent}`}>{subtitle}</p>
          )}
          {children}
        </article>
      </div>
    </div>
  );
}
