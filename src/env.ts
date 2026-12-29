/** A set of private documents. Its key in SPACES names it in URLs and in every row it owns. */
export interface SpaceConfig {
  label: string;
  /** The Access service tokens that may use it: client id to the name recorded as the author. */
  agents: Record<string, string>;
}

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      BUCKET: R2Bucket;
      /** The built admin page. Only src/admin may read it. */
      ASSETS: Fetcher;
      /** Public content host, e.g. go.joshbowen.net */
      CONTENT_HOST: string;
      /** Access-protected admin host, e.g. go-admin.joshbowen.net */
      ADMIN_HOST: string;
      /** <team>.cloudflareaccess.com */
      ACCESS_TEAM_DOMAIN: string;
      /** Application Audience (AUD) tag of the Access application */
      ACCESS_AUD: string;
      /**
       * Client id of the Access service token a Tracon node calls /mcp with.
       * The node asks the operator before it sends a write, so its writes run
       * at once; everyone else's wait on the admin page. Empty: all wait.
       */
      TRACON_CLIENT_ID: string;
      SPACES: Record<string, SpaceConfig>;
    }
  }
}

export type Env = Cloudflare.Env;
