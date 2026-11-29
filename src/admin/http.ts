export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body) + "\n", {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

export function error(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

/** Thrown by handlers to return an error response from anywhere. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The admin page's policy. Its script and styles are files of this origin and
 * nothing else runs: no inline script, no form posts, no framing. Style
 * attributes are allowed because the page sets them on its own elements. The
 * page talks to the API with same-origin fetch only.
 */
export const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * Headers every admin response carries. No cookie is ever set. Nothing is
 * stored unless `immutable` says the answer is a build file whose name
 * carries its content hash, and then only by the browser that asked.
 */
export function withAdminHeaders(res: Response, immutable = false): Response {
  const out = new Response(res.body, res);
  out.headers.set("Cache-Control", immutable ? "private, max-age=31536000, immutable" : "no-store");
  out.headers.set("X-Content-Type-Options", "nosniff");
  out.headers.set("Referrer-Policy", "no-referrer");
  out.headers.set("X-Frame-Options", "DENY");
  out.headers.set("Cross-Origin-Resource-Policy", "same-origin");
  return out;
}
