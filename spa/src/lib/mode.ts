// Where the page is running. Framed by a Tracon node it is a plugin page: it
// cannot be installed, open a new tab or (in some browsers) write the
// clipboard, and the node already names it in its own navigation.
export const framed: boolean =
  typeof window !== 'undefined' &&
  (window.parent !== window || new URLSearchParams(window.location.search).has('tracon_theme'));
