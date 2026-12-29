// Private documents, as the page calls them: one operation, in one space, a
// request. The operations and what they answer are src/admin/docs.ts's.
import { DOC_KINDS, isDocSlug, OTHER, type DocFormat } from '../../../src/shared/doc-kinds';
import { share } from './api';
import { resolve, type Expiry } from './expiry';

export { DOC_KINDS, OTHER, type DocFormat };

export interface Space {
  id: string;
  label: string;
}

export interface DocAbout {
  slug: string;
  kind: string;
  title: string;
  format: DocFormat;
  hash: string;
  version: number;
  archived: boolean;
  created_at: string;
  created_by: string;
  updated_at: string;
  updated_by: string;
  is_public?: boolean;
  /** A deleted document: when it can no longer be brought back. */
  gone_after?: string;
}

export interface Publication {
  slug: string;
  url: string;
  published_at: string;
  expires_at: string | null;
  changed_since: boolean;
}

export interface Doc extends DocAbout {
  body: string;
  /** Markdown, rendered by the server with any HTML in it escaped. */
  html?: string;
  /** An HTML document, as the page it is. */
  view_url?: string;
  public: Publication | null;
}

export interface Hit {
  slug: string;
  kind: string;
  title: string;
  snippet: string;
  updated_at: string;
}

export interface Revision {
  version: number;
  title: string;
  format: DocFormat;
  hash: string;
  at: string;
  by: string;
  body?: string;
}

export const spaces = (): Promise<Space[]> => share.spaces();

/** One operation in a space. */
export const call = <T>(space: string, op: string, args: object = {}): Promise<T> => share.doc<T>(space, op, args);

const LABELS = new Map([...DOC_KINDS.map((k) => [k.kind, k.label] as const), [OTHER, 'Other'] as const]);
export const kindLabel = (kind: string): string => LABELS.get(kind) ?? kind;

/** By kind, in the order the kinds are listed; documents keep the order they came in. */
export function byKind<D extends { kind: string }>(docs: D[]): { kind: string; label: string; docs: D[] }[] {
  return [...LABELS.keys()]
    .map((kind) => ({ kind, label: kindLabel(kind), docs: docs.filter((d) => d.kind === kind) }))
    .filter((g) => g.docs.length > 0);
}

/** What `publish` takes for `expires`, or null when what was typed can't be read. */
export function expiresArg(expiry: Expiry): string | null {
  const resolved = resolve(expiry);
  if (resolved === null) return 'never';
  if ('error' in resolved) return null;
  return resolved.duration ?? resolved.at.toISOString();
}

/** Why a slug for a new document won't do: '' while there is none yet, null when it will. */
export function slugProblem(slug: string, taken: string[]): string | null {
  if (slug === '') return '';
  if (!isDocSlug(slug)) return 'Use lowercase letters, digits, dashes, dots or underscores: note-ideas, guide-deploys.';
  if (taken.includes(slug)) return `${slug} is already a document here.`;
  return null;
}
