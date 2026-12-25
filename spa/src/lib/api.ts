// The admin API, through the same client the CLI uses. Every request is
// relative to the page: the admin host serves it at `/`, a Tracon node under
// `/t/<token>/`, and both answer `api/...` beside it.
import { ShareClient, ShareError } from '../../../cli/client';
import { framed } from '@tracon/ui';

export type { BundleFile, CommonOptions, Draft, Item, Kind, PendingWrite } from '../../../cli/client';
export { ShareError };

export const share = new ShareClient({ adminUrl: '.', client: framed ? null : 'ui' });

/** What to tell the person when a call fails. Inside Tracon, `access_denied`
    means Access refused the channel's service token, which a reload can't fix. */
export function explain(e: unknown, inTracon: boolean = framed): string {
  if (e instanceof ShareError && e.code === 'access_denied') {
    return inTracon
      ? "This channel's share credential was refused. Replace it in Tracon, then reload."
      : 'Signed out of Cloudflare Access. Reload the page to sign in again.';
  }
  return e instanceof Error ? e.message : String(e);
}
