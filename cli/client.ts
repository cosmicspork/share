// HTTP client for the share admin API. It has no dependency on the CLI, the
// filesystem or the process environment, so other tools, and the admin page in
// a browser, can import it as is:
//
//   const share = new ShareClient({ adminUrl, clientId, clientSecret });
//   const item = await share.createLink({ url: "https://example.com" });
//   console.log(item.url);

import type { Draft, Item, Kind, PendingWrite } from "../src/shared/api-types";

export type { Draft, Item, Kind, PendingWrite };

export interface CommonOptions {
  slug?: string;
  title?: string;
  /** Seconds, or a duration such as "7d". */
  expires_in?: string | number;
  /** ISO 8601 timestamp. */
  expires_at?: string;
  replace?: boolean;
}

export interface BundleFile {
  /** Path inside the bundle, forward slashes, e.g. "css/app.css". */
  path: string;
  body: Blob | ArrayBuffer | Uint8Array | string;
}

export interface ClientOptions {
  /**
   * e.g. https://go-admin.joshbowen.net. The page the admin host
   * serves passes "." so every request is relative to it.
   */
  adminUrl: string;
  /** What the X-Share-Client header says; "cli" unless told otherwise. */
  client?: string;
  /** Access service token. */
  clientId?: string;
  clientSecret?: string;
  fetch?: Fetch;
}

/** As much of `fetch` as the client uses. */
export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export class ShareError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ShareError";
  }
}

export class ShareClient {
  /** The admin host's URL, without a trailing slash. */
  readonly base: string;
  private readonly auth: Record<string, string>;
  private readonly fetch: Fetch;

  constructor(opts: ClientOptions) {
    this.base = opts.adminUrl.replace(/\/+$/, "");
    // Called as a plain function: a browser's fetch refuses any other `this`.
    this.fetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.auth = { "X-Share-Client": opts.client ?? "cli" };
    if (opts.clientId && opts.clientSecret) {
      this.auth["CF-Access-Client-Id"] = opts.clientId;
      this.auth["CF-Access-Client-Secret"] = opts.clientSecret;
    }
  }

  createLink(opts: CommonOptions & { url: string }): Promise<Item> {
    return this.json("POST", "/api/links", opts);
  }

  createPaste(opts: CommonOptions & { content: string; content_type?: string }): Promise<Item> {
    return this.json("POST", "/api/pastes", opts);
  }

  createDraft(opts: CommonOptions & { sandbox?: boolean } = {}): Promise<Draft> {
    return this.json("POST", "/api/bundles", opts);
  }

  async uploadFile(draft: Draft, file: BundleFile): Promise<void> {
    const path = file.path.split("/").map(encodeURIComponent).join("/");
    await this.request("PUT", `/api/bundles/${draft.slug}/${draft.version}/files/${path}`, {
      body: file.body as BodyInit,
      headers: { "Content-Type": "application/octet-stream" },
    });
  }

  commit(draft: Draft): Promise<Item> {
    return this.json("POST", `/api/bundles/${draft.slug}/${draft.version}/commit`);
  }

  /**
   * Draft, upload every file, commit. Nothing is visible until the commit.
   * The first upload to fail stops the rest; the draft is left for the daily
   * sweep. `onUploaded` hears of each file as it lands.
   */
  async publishBundle(
    files: BundleFile[],
    opts: CommonOptions & { sandbox?: boolean } = {},
    run: { concurrency?: number; onUploaded?: (done: number, total: number, file: BundleFile) => void } = {},
  ): Promise<Item> {
    const draft = await this.createDraft(opts);
    const queue = [...files];
    let done = 0;
    let failed = false;
    const worker = async () => {
      for (let file = queue.shift(); file && !failed; file = queue.shift()) {
        try {
          await this.uploadFile(draft, file);
        } catch (e) {
          failed = true;
          throw e;
        }
        run.onUploaded?.(++done, files.length, file);
      }
    };
    await Promise.all(Array.from({ length: Math.min(run.concurrency ?? 6, files.length) }, worker));
    return this.commit(draft);
  }

  async list(opts: { kind?: Kind; limit?: number } = {}): Promise<Item[]> {
    const params = new URLSearchParams();
    if (opts.kind) params.set("kind", opts.kind);
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    const query = params.size ? `?${params}` : "";
    return (await this.json<{ items: Item[] }>("GET", `/api/items${query}`)).items;
  }

  get(slug: string): Promise<Item> {
    return this.json("GET", `/api/items/${encodeURIComponent(slug)}`);
  }

  patch(
    slug: string,
    changes: { title?: string | null; sandbox?: boolean; expires_in?: string | number; expires_at?: string | null },
  ): Promise<Item> {
    return this.json("PATCH", `/api/items/${encodeURIComponent(slug)}`, changes);
  }

  async remove(slug: string): Promise<void> {
    await this.request("DELETE", `/api/items/${encodeURIComponent(slug)}`);
  }

  async pending(): Promise<PendingWrite[]> {
    return (await this.json<{ pending: PendingWrite[] }>("GET", "/api/pending")).pending;
  }

  /** What the write's tool answered: the item, or `{ deleted: slug }`. */
  async approve(id: string): Promise<Item | { deleted: string }> {
    return (await this.json<{ result: Item | { deleted: string } }>("POST", `/api/pending/${encodeURIComponent(id)}/approve`)).result;
  }

  async discard(id: string): Promise<void> {
    await this.request("DELETE", `/api/pending/${encodeURIComponent(id)}`);
  }

  /** One operation on the private documents of a space, e.g. `read` with `{ slug }`. */
  doc<T>(space: string, op: string, args: object = {}): Promise<T> {
    return this.json("POST", `/api/docs/${encodeURIComponent(space)}/${op}`, args);
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(
      method,
      path,
      body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } },
    );
    return (await res.json()) as T;
  }

  private async request(
    method: string,
    path: string,
    init: { body?: BodyInit; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const res = await this.fetch(this.base + path, {
      method,
      body: init.body,
      headers: { ...this.auth, ...init.headers },
      // An Access login redirect means the credentials were not accepted.
      redirect: "manual",
    });
    if (res.ok) return res;

    // A browser hides a manual redirect as an opaque answer with status 0.
    if ((res.type as string) === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      throw new ShareError(res.status || 401, "access_denied", "Cloudflare Access wants a login (the session or service token was not accepted)");
    }
    let code = "http_error";
    let message = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: { code?: string; message?: string } };
      if (data.error?.code) code = data.error.code;
      if (data.error?.message) message = data.error.message;
    } catch {
      // Not our JSON: most likely Access or Cloudflare answered instead of the Worker.
      if (res.status === 401 || res.status === 403) message = "rejected by Cloudflare Access; check the service token";
    }
    throw new ShareError(res.status, code, message);
  }
}
