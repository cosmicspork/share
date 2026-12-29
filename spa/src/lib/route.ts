// Which part of the page is open, kept in the URL's hash: the page is served
// at / only, so the hash is the one place a document's address can live.
import { isDocSlug } from '../../../src/shared/doc-kinds';

export type Route = { view: 'items' } | { view: 'docs'; space: string | null; slug: string | null };

export function parseRoute(hash: string): Route {
  const [head, space, slug, ...rest] = hash.replace(/^#/, '').split('/').map(decodeURIComponent);
  if (head !== 'docs' || rest.length > 0) return { view: 'items' };
  return { view: 'docs', space: space || null, slug: (space && slug) || null };
}

export function formatRoute(route: Route): string {
  if (route.view === 'items') return '';
  return ['#docs', route.space, route.space && route.slug].filter((part): part is string => !!part).map((p, i) => (i === 0 ? p : encodeURIComponent(p))).join('/');
}

/** The document a link inside a document points at, as Tracon writes them: /docs/<space>/<slug>. */
export function docLink(href: string): { space: string; slug: string } | null {
  const m = /^\/docs\/([^/#?]+)\/([^/#?]+)(?:#.*)?$/.exec(href);
  if (!m) return null;
  const [space, slug] = [decodeURIComponent(m[1]!), decodeURIComponent(m[2]!)];
  return isDocSlug(slug) ? { space, slug } : null;
}
