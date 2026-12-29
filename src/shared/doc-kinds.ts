// A document's kind is its slug's prefix: `guide-deploys` is a guide. Edit
// this list to change the kinds; documents are filed when they are read, so
// nothing stored has to change with it.

export interface DocKind {
  kind: string;
  label: string;
  /** What an agent is told it is for. */
  description: string;
}

export const DOC_KINDS: readonly DocKind[] = [
  { kind: "guide", label: "Guides", description: "how to do something" },
  { kind: "ref", label: "References", description: "facts to look up" },
  { kind: "architecture", label: "Architecture", description: "how something is built and why" },
  { kind: "proposal", label: "Proposals", description: "a change put forward for a decision" },
  { kind: "plan", label: "Plans", description: "the steps of agreed work" },
  { kind: "repo", label: "Repositories", description: "working notes on one repository" },
  { kind: "note", label: "Notes", description: "working notes" },
  { kind: "meeting", label: "Meetings", description: "notes of a meeting" },
  { kind: "inbox", label: "Inbox", description: "unsorted, to be filed later" },
];

export const OTHER = "other";

export const kindOf = (slug: string): string =>
  DOC_KINDS.find((k) => slug === k.kind || slug.startsWith(`${k.kind}-`))?.kind ?? OTHER;

/** The rule Tracon's documents follow, so every slug there is one here. */
export const isDocSlug = (slug: string): boolean => /^[a-z0-9_-][a-z0-9._-]{0,119}$/.test(slug);

export type DocFormat = "markdown" | "html";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };

/** The words of an HTML page, to search and to name it by. Never served as markup. */
export function htmlText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->|<(script|style|head|svg)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<\/?(?:p|div|section|article|h[1-6]|li|tr|table|ul|ol|br|hr)\b[^>]*>/gi, "\n\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name: string) => ENTITIES[name]!)
    .replace(/[^\S\n]+/g, " ")
    .replace(/\s*\n\s*\n\s*/g, "\n\n")
    .trim();
}

/** Markdown's first `# ` heading or a page's <title>, else the slug in words. */
export function titleOf(slug: string, body: string, format: DocFormat): string {
  const heading = format === "html" ? htmlText(/<title\b[^>]*>([\s\S]*?)<\/title/i.exec(body)?.[1] ?? "") : /^# +(.+?)\s*$/m.exec(body)?.[1];
  if (heading) return heading.slice(0, 300);
  const kind = kindOf(slug);
  const rest = slug.startsWith(`${kind}-`) ? slug.slice(kind.length + 1) : slug;
  return rest.replaceAll("-", " ");
}

const SECTION = 1600;

/** A body in pieces to search: cut at headings, and long pieces at blank lines. */
export function sections(body: string): string[] {
  const out: string[] = [];
  let piece = "";
  let fence = false;
  const flush = () => {
    if (piece.trim()) out.push(piece.trim());
    piece = "";
  };
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    // A heading with next to nothing above it stays with what came before.
    if ((!fence && /^#{1,6} /.test(line) && piece.replace(/^#.*$/gm, "").trim().length >= 40) || (line.trim() === "" && piece.length >= SECTION)) flush();
    piece += line + "\n";
  }
  flush();
  return out;
}
