/**
 * Joins conditional class names, filtering out falsy values. The reference
 * implementation used clsx + tailwind-merge; this avoids adding two new
 * dependencies for something this small — no class-conflict resolution is
 * needed since components here don't accept arbitrary overriding classes
 * the way a shared design-system library's would.
 */
export function cn(...classes: (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(' ');
}
