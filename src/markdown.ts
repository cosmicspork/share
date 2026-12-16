// Markdown pastes, rendered for the paste viewer. Raw HTML in the source is
// escaped (`html: false`), and markdown-it's own link check refuses
// javascript:, vbscript:, file: and non-image data: URLs. The viewer's CSP
// loads nothing, so an image is shown as a link to it rather than an <img>
// the browser would block (and that could track the reader if it loaded).
import MarkdownIt from "markdown-it";

const md = new MarkdownIt({ html: false, linkify: true, typographer: false });

md.renderer.rules.link_open = (tokens, idx, options, _env, self) => {
  tokens[idx]?.attrSet("rel", "noopener noreferrer nofollow");
  return self.renderToken(tokens, idx, options);
};

md.renderer.rules.image = (tokens, idx) => {
  const token = tokens[idx];
  if (!token) return "";
  const src = token.attrGet("src") ?? "";
  const alt = token.children ? md.renderer.renderInlineAsText(token.children, md.options, {}) : token.content;
  const text = md.utils.escapeHtml(alt || src);
  // A refused URL leaves src empty: show the words without a link.
  if (!src) return text;
  return `<a href="${md.utils.escapeHtml(src)}" rel="noopener noreferrer nofollow">${text}</a>`;
};

/** Whether a paste's declared type is Markdown, ignoring parameters such as charset. */
export function isMarkdown(contentType: string | null | undefined): boolean {
  return (contentType ?? "").split(";")[0]?.trim().toLowerCase() === "text/markdown";
}

export function renderMarkdown(source: string): string {
  return md.render(source);
}
