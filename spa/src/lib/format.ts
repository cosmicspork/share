const KIB = 1024;
const MIB = KIB * KIB;

/** `812 B`, `4.1 KiB`, `2.3 MiB`. */
export function bytes(n: number): string {
  if (n < KIB) return `${n} B`;
  if (n < MIB) return `${(n / KIB).toFixed(1)} KiB`;
  return `${(n / MIB).toFixed(1)} MiB`;
}

/** `1 file`, `14 files`. */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

const DAY = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const DAY_YEAR = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const MOMENT = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit'
});

/** `Nov 27`, with the year when it is not this one. */
export function day(iso: string, now = new Date()): string {
  const d = new Date(iso);
  return (d.getFullYear() === now.getFullYear() ? DAY : DAY_YEAR).format(d);
}

/** `Dec 11, 2026, 09:00`. */
export function moment(d: Date): string {
  return MOMENT.format(d);
}

/** How far off a moment is: `in 40 minutes`, `in 12 days`, `2 hours ago`. */
export function fromNow(at: Date, now = Date.now()): string {
  const seconds = Math.round((at.getTime() - now) / 1000);
  const size = Math.abs(seconds);
  const [n, unit] =
    size < 90
      ? [size, 'second']
      : size < 90 * 60
        ? [Math.round(size / 60), 'minute']
        : size < 36 * 3600
          ? [Math.round(size / 3600), 'hour']
          : [Math.round(size / 86400), 'day'];
  const span = count(n, unit as string);
  return seconds >= 0 ? `in ${span}` : `${span} ago`;
}

/** How long ago something was done. A clock a little ahead of this one is not the future. */
export function ago(iso: string, now = Date.now()): string {
  const at = new Date(iso);
  return now - at.getTime() < 10_000 ? 'just now' : fromNow(at, now);
}

/** The Sandboxed toggle's hint, the same on the new-bundle form and the editor. */
export const SANDBOX_HINT = "Scripts can't use cookies or localStorage, or read the bundle's own files with fetch. Turn off only for pages you wrote.";
