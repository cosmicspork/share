// The admin API, through the same client the CLI uses. Every request is
// relative to the page: the admin host serves it at `/`, a Tracon node under
// `/t/<token>/`, and both answer `api/...` beside it.
import { ShareClient, ShareError } from '../../../cli/client';
import { framed } from '@tracon/ui';

export type { BundleFile, CommonOptions, Draft, Item, Kind } from '../../../cli/client';
export { ShareError };

export const share = new ShareClient({ adminUrl: '.', client: framed ? null : 'ui' });

/** What to tell the person when a call fails. */
export function explain(e: unknown): string {
  if (e instanceof ShareError && e.code === 'access_denied') {
    return 'Signed out of Cloudflare Access. Reload the page to sign in again.';
  }
  return e instanceof Error ? e.message : String(e);
}
