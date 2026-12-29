// The admin host: the write API under /api/, the same as agent tools at /mcp,
// and the admin page (the built files of spa/) everywhere else.
//
// It shares a registrable domain with the content host, so a browser counts
// the two as same-site and script in a published bundle can send requests
// here that carry the Access cookie. Access alone therefore proves nothing
// about who wrote the request; every check below has to pass as well.
import type { Env } from "../env";
import { handleApi } from "./api";
import { verifyAccessJwt } from "./auth";
import { handleMcp } from "./mcp";
import { viewDoc } from "./docs";
import { ApiError, error, PAGE_CSP, withAdminHeaders } from "./http";
import { enter } from "./spaces";

/** Where the page's build puts files named by their content hash. */
const HASHED = "/assets/";

export async function handleAdmin(req: Request, env: Env): Promise<Response> {
  const res = await route(req, env);
  return withAdminHeaders(res, res.ok && new URL(req.url).pathname.startsWith(HASHED));
}

async function route(req: Request, env: Env): Promise<Response> {
  const safe = req.method === "GET" || req.method === "HEAD";

  // No preflight is ever answered. The API needs no CORS, so a cross-origin
  // caller that has to ask first (see requireJsonOrCustomHeader) stops here.
  if (req.method === "OPTIONS") {
    return error(405, "method_not_allowed", "preflight requests are not answered");
  }

  if (!safe) {
    const site = req.headers.get("Sec-Fetch-Site");
    if (site !== null && site !== "same-origin" && site !== "none") {
      return error(403, "cross_site", "cross-site requests are not allowed");
    }
    const origin = req.headers.get("Origin");
    if (origin !== null && origin !== `https://${env.ADMIN_HOST}`) {
      return error(403, "bad_origin", "requests from this origin are not allowed");
    }
  }

  const who = await verifyAccessJwt(req.headers.get("Cf-Access-Jwt-Assertion"), env);
  if (!who) {
    return error(401, "unauthorized", "missing or invalid Access token");
  }

  const { pathname } = new URL(req.url);
  if (pathname.startsWith("/api/")) return handleApi(req, env, pathname, who);
  const mcp = /^\/mcp(?:\/([^/]+))?$/.exec(pathname);
  if (mcp) return handleMcp(req, env, who, mcp[1] ?? null);
  const doc = safe ? /^\/docs\/([^/]+)\/([^/]+)\/$/.exec(pathname) : null;
  if (doc) {
    try {
      return await viewDoc(env, enter(env, who, doc[1]!, "page").space, doc[2]!);
    } catch (e) {
      if (e instanceof ApiError) return error(e.status, e.code, e.message);
      throw e;
    }
  }
  if (!safe) {
    return pathname === "/"
      ? error(405, "method_not_allowed", "method not allowed")
      : error(404, "not_found", "not found");
  }
  return page(req, env);
}

/**
 * A file of the admin page, reached only past every check above. There is no
 * fallback to the page for a path that names no file: the page lives at / and
 * anything else is a 404, as it was before the page had files.
 */
async function page(req: Request, env: Env): Promise<Response> {
  const res = await env.ASSETS.fetch(req);
  if (res.status === 404) return error(404, "not_found", "not found");
  const out = new Response(res.body, res);
  out.headers.set("Content-Security-Policy", PAGE_CSP);
  return out;
}
