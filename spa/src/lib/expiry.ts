// When an item stops being served: never, a preset, or something typed in.
// The API takes a duration (`expires_in`) or a moment (`expires_at`); what is
// typed can be either, so it is read here and shown back before it is sent.
import { parseDuration } from '../../../src/shared/duration';

export const PRESETS = ['1d', '7d', '30d'] as const;
export type Choice = 'never' | (typeof PRESETS)[number] | 'custom';

export interface Expiry {
  choice: Choice;
  /** What was typed, when the choice is custom. */
  custom: string;
}

export type Resolved = { at: Date; duration: string | null } | { error: string };

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{2}(?::\d{2})?)$/;

/**
 * Read a custom expiry: a duration as the CLI takes it (`90s`, `30m`, `36h`,
 * `7d`, `2w`), a date (`2026-12-11`, the start of that day here) or a date
 * and time (`2026-12-11 09:00`, local). Anything else a Date can read, such
 * as a full ISO timestamp, is taken as it is.
 */
export function resolveCustom(input: string, now = Date.now()): Resolved {
  const text = input.trim();
  if (text === '') return { error: 'Type a duration such as 36h or 2w, or a date and time.' };

  const seconds = parseDuration(text.toLowerCase());
  if (seconds !== null) return { at: new Date(now + seconds * 1000), duration: text.toLowerCase() };
  if (/^\d+\s*[a-z]+$/i.test(text)) {
    return { error: 'A duration is a number and one of s, m, h, d or w: 36h, 2w.' };
  }

  const dateTime = DATE_TIME.exec(text);
  const at = DATE_ONLY.test(text)
    ? new Date(`${text}T00:00`)
    : dateTime
      ? new Date(`${dateTime[1]}T${dateTime[2]!.padStart(5, '0')}`)
      : new Date(text);
  if (Number.isNaN(at.getTime())) return { error: 'Not a duration or a date: try 36h, 2w or 2026-12-11 09:00.' };
  if (at.getTime() <= now) return { error: 'That moment has already passed.' };
  return { at, duration: null };
}

/** The moment a choice comes to, or null for never. */
export function resolve(expiry: Expiry, now = Date.now()): Resolved | null {
  if (expiry.choice === 'never') return null;
  return resolveCustom(expiry.choice === 'custom' ? expiry.custom : expiry.choice, now);
}

/**
 * The fields to send. Creating, never is said by leaving both out; changing
 * an item, it has to be said, as `expires_at: null`.
 */
export function payload(
  expiry: Expiry,
  editing: boolean,
  now = Date.now()
): { expires_in?: string; expires_at?: string | null } {
  const resolved = resolve(expiry, now);
  if (resolved === null) return editing ? { expires_at: null } : {};
  if ('error' in resolved) throw new Error(resolved.error);
  return resolved.duration !== null ? { expires_in: resolved.duration } : { expires_at: resolved.at.toISOString() };
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** A moment as it is typed back into the custom field: local `2026-12-11 09:00`. */
export function typed(at: Date): string {
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** The choice that shows an item's present expiry. */
export function fromItem(expiresAt: string | null): Expiry {
  return expiresAt === null ? { choice: 'never', custom: '' } : { choice: 'custom', custom: typed(new Date(expiresAt)) };
}
