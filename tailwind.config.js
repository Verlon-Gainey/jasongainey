/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      // Match the live Elementor site's breakpoints: its tablet layout runs
      // through 1024px and desktop starts at 1025px (e.g. the header badge
      // overlay in App.tsx only applies from 1025px up).
      screens: { lg: '1025px' },
      colors: {
        // gold and black are the site's accent and background colours (Site
        // Settings), set as CSS variables by useSiteTheme; index.css holds
        // the defaults. The rest are fixed shades.
        brand: {
          black: 'rgb(var(--color-background) / <alpha-value>)',
          gray: '#7A7A7A',
          gold: 'rgb(var(--color-accent) / <alpha-value>)',
          cream: '#EDE0D4', // "Choco"
          'cream-light': '#F9F5F3', // "Light Choco" — use with bg-brand-cream-light/25 etc.
          'cream-muted': '#DDD4CC', // "Sub Head 2"
          tan: '#A48971', // "Trans Date" base — use with /20 opacity
        },
      },
      fontFamily: {
        // The three fonts are Site Settings (display, body, headline), set as
        // CSS variables by useSiteTheme; index.css holds the defaults
        // (Mohave, Roboto and Cardo, from the original site's Elementor CSS).
        display: ['var(--font-display)', 'sans-serif'],
        sans: ['var(--font-body)', 'sans-serif'],
        hero: ['var(--font-headline)', 'serif'],
      },
    },
  },
  plugins: [],
};
