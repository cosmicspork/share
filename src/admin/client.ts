// The admin API's own client, answered by this Worker without leaving it, so
// a tool call passes the same validation as a request from the page.
import { ShareClient } from "../../cli/client";
import type { Env } from "../env";
import { handleApi } from "./api";

/** Past Access already: only a request that ./index let in may be given one. */
export function localClient(env: Env): ShareClient {
  return new ShareClient({
    adminUrl: `https://${env.ADMIN_HOST}`,
    client: "mcp",
    fetch: (input, init) => handleApi(new Request(input, init), env, new URL(input).pathname, null),
  });
}
