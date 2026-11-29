// What another app handed over through the phone's share sheet. The manifest
// asks for it as a GET to the page itself (`?title=&text=&url=`), so nothing
// but the page has to answer it.

/** The link in a share: its `url`, or the first one in its `text`. */
export function sharedUrl(search: string): string | null {
  const params = new URLSearchParams(search);
  const candidates = [params.get('url'), params.get('text')];
  for (const candidate of candidates) {
    const found = /https?:\/\/[^\s<>"']+/i.exec(candidate ?? '');
    if (found) return found[0];
  }
  return null;
}
