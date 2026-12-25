// The JSON the admin API speaks, with no dependency on the Worker's bindings,
// so the Worker, the CLI and the admin page all import the same shapes.
import type { Kind } from "./kinds";

export type { Kind };

/** An item as the admin API returns it. Timestamps are ISO 8601. */
export interface Item {
  slug: string;
  kind: Kind;
  /** Public URL on the content host. */
  url: string;
  title: string | null;
  target: string | null;
  version: string | null;
  content_type: string | null;
  /** Bundles only; null for the other kinds. */
  sandbox: boolean | null;
  size: number;
  file_count: number;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
  expired: boolean;
}

/** A write asked for over MCP that waits for the operator. */
export interface PendingWrite {
  id: string;
  /** The tool that was called, e.g. publish_paste. */
  tool: string;
  /** Who Access said was calling: an address, or a service token's client id. */
  caller: string;
  summary: string;
  /** What it would do, as Markdown. */
  body: string;
  created_at: string;
}

/** A bundle upload in progress, as `POST /api/bundles` answers. */
export interface Draft {
  slug: string;
  version: string;
  upload_url: string;
  commit_url: string;
}
