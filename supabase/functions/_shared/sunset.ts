// Sunset calculation — no external API, no cost, deterministic for a given
// date/lat/lon (so callers can cache freely; sunset for a fixed location and
// date never changes). Implements the standard low-precision solar-position
// formulas from Jean Meeus' "Astronomical Algorithms" (same public-domain
// math underlying most sunrise/sunset calculators, including the widely
// used "SunCalc" library). Accurate to within about a minute, which is
// comfortably inside the 1-hour buffer this cutoff is used for.

const RAD = Math.PI / 180;
const DAY_MS = 1000 * 60 * 60 * 24;
const J1970 = 2440588;
const J2000 = 2451545;
const OBLIQUITY = RAD * 23.4397;

function toJulian(date: Date): number {
  return date.valueOf() / DAY_MS - 0.5 + J1970;
}

function fromJulian(j: number): Date {
  return new Date((j + 0.5 - J1970) * DAY_MS);
}

function toDays(date: Date): number {
  return toJulian(date) - J2000;
}

function solarMeanAnomaly(d: number): number {
  return RAD * (357.5291 + 0.98560028 * d);
}

function eclipticLongitude(M: number): number {
  const C = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
  const P = RAD * 102.9372; // perihelion of Earth
  return M + C + P + Math.PI;
}

function declination(l: number): number {
  return Math.asin(Math.sin(0) * Math.cos(OBLIQUITY) + Math.cos(0) * Math.sin(OBLIQUITY) * Math.sin(l));
}

function julianCycle(d: number, lw: number): number {
  return Math.round(d - 0.0009 - lw / (2 * Math.PI));
}

function approxTransit(Ht: number, lw: number, n: number): number {
  return 0.0009 + (Ht + lw) / (2 * Math.PI) + n;
}

function solarTransitJ(ds: number, M: number, L: number): number {
  return J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
}

function hourAngle(h: number, phi: number, d: number): number {
  return Math.acos((Math.sin(h) - Math.sin(phi) * Math.sin(d)) / (Math.cos(phi) * Math.cos(d)));
}

/**
 * Returns sunset (UTC) for the given date (any time on that date; only the
 * calendar date is used) and location. Returns null if the location has no
 * sunset that day (polar cases) — not expected for this business's
 * locations, but handled rather than throwing.
 */
export function calculateSunset(lat: number, lon: number, date: Date): Date | null {
  const lw = RAD * -lon;
  const phi = RAD * lat;
  const d = toDays(date);
  const n = julianCycle(d, lw);
  const ds = approxTransit(0, lw, n);
  const M = solarMeanAnomaly(ds);
  const L = eclipticLongitude(M);
  const dec = declination(L);
  const Jnoon = solarTransitJ(ds, M, L);

  const h0 = -0.833 * RAD; // standard sunset altitude, accounting for atmospheric refraction
  const w = hourAngle(h0, phi, dec);
  if (Number.isNaN(w)) return null; // sun never sets/rises that day at this latitude

  const a = approxTransit(w, lw, n);
  const Jset = solarTransitJ(a, M, L);

  return fromJulian(Jset);
}
