# share

A personal publishing service on one Cloudflare Worker, which also keeps
[private documents](#documents). It hosts three kinds of thing under short slugs:

| Kind       | What it is                           | `https://go.joshbowen.net/<slug>`                 |
| ---------- | ------------------------------------ | ------------------------------------------------- |
| **bundle** | a folder with a root `index.html`    | redirects to `/<slug>/`, which serves the folder   |
| **paste**  | text or markdown, up to 1 MiB        | an escaped viewer; `/<slug>/raw` is `text/plain`   |
| **link**   | a redirect to an `http(s)` URL       | a 302 to the target                                |

Two hostnames, one Worker:

- `go.joshbowen.net` is public and read-only (GET and HEAD), but for the `PUT` of
  a one-time [upload link](#sending-a-bundle-as-a-zip). It sets no cookies and has
  no index.
- `go-admin.joshbowen.net` has the JSON API under `/api/` and the admin page
  at `/`, and the private documents. It sits behind Cloudflare Access.

Any other hostname gets a 404, and `workers_dev` / `preview_urls` are off so
there is no URL that reaches the API around Access.

## Admin page

`https://go-admin.joshbowen.net/` lists what is published and publishes more.
It is a Svelte app (`spa/`) built on [`@tracon/ui`], and the Worker serves its
built files.

- **Library.** Filter by kind or text, copy or open a URL, and open a row to
  change its title, expiry or sandbox, replace a bundle's files, or delete it.
- **New.** A link, a paste, or a bundle: drop or choose a folder (or one
  `.html` file) and the page lists what it would publish and runs the commit's
  own checks first (a root `index.html`, 256 files, 20 MiB in total, 16 MiB a
  file, publishable names). Nothing is uploaded until they pass. A slug that
  is taken has to be replaced on purpose.
- **Documents.** The private documents, a space at a time: see
  [Documents](#documents).
- **Expiry** is Never, a preset, or Custom: a duration (`36h`, `2w`) or a date
  and time (`2026-12-11 09:00`, local), shown back as the moment it comes to.
- **On a phone** the page installs to the home screen, and a + in the corner
  opens the three kinds. Installed on Android it is also a share target:
  sharing a link from another app opens New link with it filled in. iOS has no
  share targets for web apps.

[`@tracon/ui`]: https://github.com/cosmicspork/tracon/tree/main/packages/ui

## Documents

Private documents, Markdown or HTML, live beside what is published and are never
served on the public host. A document has a slug, `<kind>-<name>`, whose prefix
files it (`guide-deploys` is a guide); the kinds are in
`src/shared/doc-kinds.ts`.

- **Nothing is lost by a write.** Every body a document has had is kept, an edit
  made against an old copy is refused, and a deleted document can be brought back
  for 30 days.
- **Publish** makes a public copy of a document as it is now: a paste from
  Markdown, a bundle from HTML. Later edits stay private until it is published
  again, at the same URL. Delete the public item to take it down.
- **HTML** is one self-contained page, handled as a bundle of one file. Its
  private view, `/docs/<space>/<slug>/` on the admin host, runs sandboxed in an
  origin of its own and can load and send nothing. A site of several files is a
  bundle.
- **Search** is by words, over titles and text, leaving archived documents out.

**Spaces** are separate sets of documents, set in `SPACES` in `wrangler.jsonc`.
You see them all. A service token gets only those that list it under `agents`,
and one listed nowhere gets no documents; it can still publish.

Agents read documents freely, and can write only through Tracon, which asks you
first: see [MCP](#mcp). A service token can also read them over `/api`, and change
nothing there.

On the admin page, **Documents** lists a space's documents by kind, with the
archived and the deleted (for 30 days) a step away, and searches the words in
them. A document opens at an address of its own (`/#docs/<space>/<slug>`) to be
read, edited, compared with any version it has had, restored to one, and
published or unpublished. Links between documents written as
`/docs/<space>/<slug>` open in the page.

**Import a folder** takes what `tracon doc export` writes: `<slug>.md`, the
archived ones under `archive/`, and `<slug>.html` beside them. It first runs
without changing anything and says what it would do. Run again with the same
folder, it takes only what changed there, and leaves alone a document edited or
deleted in share since unless you tell it to overwrite.

## MCP

`https://go-admin.joshbowen.net/mcp` serves MCP over streamable HTTP, behind
the same Access check as the API, and not on the public host. Its tools are
`list`, `show`, `read`, `publish_bundle`, `upload_start`, `publish_upload`,
`bundle_edit`, `publish_paste`, `publish_link`, `update` and `delete`, and for documents `doc_list`, `doc_search`, `doc_read`, `doc_write`,
`doc_edit`, `doc_archive`, `doc_delete` and `doc_publish`. Content is sent in the call, or for a
bundle as a zip: share reads nothing from a machine's disk. A request is at most 16 MiB, so send a
larger bundle as a zip, or publish it from the admin page. There are no sessions and no event stream.

`read` gives an item's content back as it is stored, so an agent can change a
bundle without the folder it came from. With a `slug` alone it lists a bundle's
files, or gives a paste's source or a link's target; with a `path` it gives that
file, in the encoding `publish_bundle` takes. A file over 48 KiB comes in parts:
each has a `next_offset` to pass back as `offset`, until the last. It is at `/mcp`
only, and not in the API.

`bundle_edit` changes files of a published bundle without sending the rest, and
keeps its slug, title, expiry and sandbox setting. An edit replaces an `old_str`
that occurs exactly once in each file it names (or, with `"*"`, in each text file
that has it), or adds, replaces or deletes one whole file. `if_version` is the
`version` that `show` and `read` give, and an edit made against an older one is
refused. All the edits of a call apply or none do, and readers see the old bundle
until the new one is complete. With `dry_run` nothing changes: the answer has each
file's match count and the lines that would change. Like `read`, it is at `/mcp`
only.

### Sending a bundle as a zip

An agent has to write out every byte it gives `publish_bundle`. When the files are
on a disk, its shell can send them instead, large and binary ones too:

```sh
cd site && zip -qr ../site.zip . && cd ..     # index.html at the zip's root
stat -c %s site.zip; sha256sum site.zip       # size and sha256, for upload_start
curl --fail-with-body -T site.zip "$url"      # the url that upload_start gave
```

1. `upload_start(size, sha256)` gives an `upload_id` and a one-time URL on
   `go.joshbowen.net`. Nothing is published, so there is nothing to ask about.
2. The `PUT` takes that zip alone. share checks its size and hash and every bundle
   rule, and answers with the file list or with what is wrong.
3. `publish_upload(upload_id, sha256, …)` makes it live, as any write does, once
   you have allowed it. With `replace`, a title, expiry or sandbox setting left out
   stays as it is.

The URL works for one successful upload, within 15 minutes. It holds a random
256-bit token, of which share keeps only the hash, and a wrong, used or expired one
gets the same 404. The path is reserved, answers only `PUT` and has no CORS. Unzipping
stops at the bundle limits, and refuses absolute paths, `..`, links and anything
damaged. An upload is never served. It can be published for a day, and is then
deleted by the next `upload_start` or the daily cron.

The token is in the URL, so it is written in hex: Workers Logs [blanks a run of 32
or more hex digits][redaction] in the URLs it keeps.

[redaction]: https://developers.cloudflare.com/workers/runtime-apis/handlers/tail/#tailrequest

### Who may call what

The document tools work in one space. A service token with one space gets them at
`/mcp`. Anyone else, you included, names the space in the URL: `/mcp/personal`.
`doc_list`, `doc_search` and `doc_read` run at once; the rest are writes.

Everything published is public, and an MCP client may run a tool without asking
anyone. So a write runs only when it comes from the service token named by
`TRACON_CLIENT_ID` in `wrangler.jsonc`, because a Tracon node asks you first.
A write from any other caller, your own MCP client included, is refused, and so
is every write while that variable is empty. share keeps no approvals of its
own, so you are asked in one place: Tracon's cards.

share can say on that card what the write would do. It answers Tracon's
`tracon/preview` for every tool: what would be published, changed or removed,
or the document's new text. The approved call brings back the preview's token,
and share applies it only while the item or document is as the card showed it.
Otherwise nothing is written and Tracon asks again. A preview is a read and
changes nothing, so anyone who can call a tool may ask for one.

For what is published, this guards `/mcp` only. A service token that can reach
`/mcp` can also publish through `/api`, which asks nobody, so give one only to a client you trust with that.

### Connecting Tracon

1. In Zero Trust, create a service token for the node and include it in the admin
   application's **Service Auth** policy.
2. Set `TRACON_CLIENT_ID` in `wrangler.jsonc` to the token's client id, and deploy.
   The id is not a secret.
3. Store the token on the node as two credentials, one for each header:

   ```toml
   # share-mcp.toml, mode 600, then: tracon credential import share-mcp.toml
   [credentials.share-mcp-id]
   channels = ["personal"]
   [credentials.share-mcp-id.env]
   TOKEN = "xxxxxxxx.access"

   [credentials.share-mcp-secret]
   channels = ["personal"]
   [credentials.share-mcp-secret.env]
   TOKEN = "xxxxxxxx"
   ```

4. If the node still has the old share plugin, remove it, since a plugin and a
   server can't share a name. In a mesh, `tracon plugin rm share` on a node that
   holds the operator key removes it from every node.
5. Add to each node's `node.toml` (`headers` needs Tracon 0.82 or later):

   ```toml
   [[mcp_server]]
   name = "share"
   url = "https://go-admin.joshbowen.net/mcp"
   channels = ["personal"]
   headers = { "CF-Access-Client-Id" = "share-mcp-id", "CF-Access-Client-Secret" = "share-mcp-secret" }
   allow = ["list", "show", "read", "upload_start", "doc_list", "doc_search", "doc_read"]
   ask = ["publish_*", "bundle_edit", "update", "delete", "doc_write", "doc_edit", "doc_archive", "doc_delete", "doc_publish"]
   ```

   The tools keep their names, such as `share__list`. Keep every write under
   `ask`: share asks nobody itself. `publish_*` covers `publish_upload`. The one
   write under `allow` is `upload_start`, which makes nothing public. The cards show the call's exact
   arguments. With Tracon 0.83 or later, add `preview = true` and they show
   share's preview in their place, which a card then needs before it can be
   allowed.

## API

All on `go-admin.joshbowen.net`, JSON in and out. Errors are
`{"error": {"code", "message"}}`.

| Method and path                                    | Body                                              |
| -------------------------------------------------- | ------------------------------------------------- |
| `GET /api/items?kind=&limit=&offset=`              | lists, most recently updated first                |
| `GET /api/items/<slug>`                            |                                                   |
| `PATCH /api/items/<slug>`                          | `title`, `sandbox`, `expires_at` / `expires_in`   |
| `DELETE /api/items/<slug>`                         |                                                   |
| `POST /api/links`                                  | `url` + common                                    |
| `POST /api/pastes`                                 | `content`, `content_type` (`text/*`) + common     |
| `POST /api/bundles`                                | `sandbox` + common; returns `{slug, version}`     |
| `PUT /api/bundles/<slug>/<version>/files/<path>`   | the raw file                                      |
| `POST /api/bundles/<slug>/<version>/commit`        |                                                   |
| `GET /api/spaces`                                  | the document spaces the caller may use            |
| `POST /api/docs/<space>/<op>`                      | see below                                         |

Common fields: `slug`, `title`, `replace`, and either `expires_in` (seconds or
`"7d"`) or `expires_at` (ISO 8601; `null` clears it in a PATCH).

A document `<op>` is a tool's name without `doc_`, with the same arguments, and
also `history` (`slug`), `revision` (`slug`, `version`), `undelete` (`slug`),
`list` with `deleted`, `read` with `render` (Markdown as HTML, with any HTML in
the source escaped), and `import` (`slug`, `body`, `format`, `archived`,
`replace`, `dry_run`). Those that change something are for a signed-in person
only.

Every write needs `Content-Type: application/json` or an `X-Share-Client`
header (any value). With a service token:

```sh
curl https://go-admin.joshbowen.net/api/links \
  -H "CF-Access-Client-Id: $SHARE_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $SHARE_ACCESS_CLIENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"url": "https://example.com", "slug": "ex", "expires_in": "7d"}'
```

Publishing a bundle is draft, upload, commit. Uploaded files sit under a
version that nothing points at; the commit checks them (an `index.html`, at
most 256 files, 20 MiB in total, 16 MiB per file) and then switches the slug to
the new version in one statement. Readers see the old bundle or the new one,
never a mixture. The previous version's files are deleted after the switch, and
drafts left uncommitted for a day are deleted by the next commit or the daily
cron.

Bundles are served with `Content-Security-Policy: sandbox allow-scripts
allow-popups allow-forms allow-modals` unless published with `sandbox` false.
Sandboxed pages run scripts but get an opaque origin, so no `localStorage`,
cookies or same-origin `fetch`. Turn the sandbox off only for pages you wrote.

## How the admin host is protected

Both hosts are under `joshbowen.net`, so to a browser they are the same site:
JavaScript in a published bundle can send requests to the admin host that
carry the Access cookie. Access on its own therefore does not prove that a
request came from the admin page. Each admin request has to pass all of:

1. A valid `Cf-Access-Jwt-Assertion`: RS256 signature checked against the
   team's published keys, plus `aud`, `iss` and `exp`.
2. For anything but GET and HEAD: `Sec-Fetch-Site`, when present, must be
   `same-origin` or `none`, and `Origin`, when present, must be the admin
   host's own.
3. A JSON content type or the custom header, which a browser cannot send
   cross-origin without a preflight. Preflights are never answered, and no
   CORS header is ever sent.

The Worker sets no cookies. The admin page talks to the API with same-origin
`fetch` only, and its CSP allows script from its own files alone and forbids
form posts and framing.

The page's files are bound to the Worker as static assets with
`run_worker_first`, and only the admin path, past the Access check, ever reads
them. Left to itself the platform would serve them on both hosts, ahead of the
Worker. There is no fallback to the page: a path that names no file is a 404.
The web manifest is requested with credentials, because Access answers a
request without its cookie with a login page, and the service worker caches
the page's own files only, never anything under `/api/`.

## Setup

These are the one-time manual steps. Nothing in this repository creates
Cloudflare resources or deploys by itself except CI on `main`.

1. **R2 bucket.** `bunx wrangler r2 bucket create share`. Buckets are bound by
   name, so `wrangler.jsonc` needs no change unless you pick another name.
2. **D1 database.** `bunx wrangler d1 create share`, then put the printed
   `database_id` into `wrangler.jsonc` in place of the all-zero placeholder.
3. **Access application.** In Zero Trust, add a self-hosted application for
   `go-admin.joshbowen.net` (the whole host, no path) with an Allow policy for
   your own identity. Leave its CORS settings empty. Then set in
   `wrangler.jsonc`:
   - `ACCESS_TEAM_DOMAIN`: `<your-team>.cloudflareaccess.com`
   - `ACCESS_AUD`: the application's Audience (AUD) tag

   Neither is a secret. While either is empty the admin host rejects everything.
   `TRACON_CLIENT_ID` is optional: see [MCP](#mcp).
4. **Repository secrets.** `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
   The token has to be able to deploy Workers with custom domains on the
   `joshbowen.net` zone and to edit D1 (migrations run in CI) and R2.
5. **Deploy.** Merge to `main`. CI applies the D1 migrations and then runs
   `wrangler deploy`, which attaches both custom domains. Do the Access setup
   first: until `ACCESS_AUD` is set the API is closed, which is the safe way
   round.

## Development

Requires [bun](https://bun.sh) and [just](https://github.com/casey/just);
wrangler also needs Node.

```sh
just            # list recipes
just dev        # build the page, then a local Worker on http://localhost:8787
just dev-spa    # the page alone on Vite, rebuilt as you edit, using `just dev` for its API
just build-spa  # spa/dist, which the Worker serves
just test       # the Worker (vitest, in the Workers runtime) and the page
just check      # typecheck the Worker and the page
just migrate    # apply D1 migrations to production (--local for the dev database)
just deploy     # break-glass: check, test, migrate, deploy
```

`just dev` runs the real Worker behind `scripts/dev-entry.ts`, a wrapper that
stands in for Cloudflare Access on one port: `/`, `/api/*`, `/mcp` and the page's files
go to the admin host with a freshly signed token, every other path goes to the
content host.
The Worker's own token verification still runs. The URLs it gives for published
items, and for upload links, name the production host; open them on `localhost:8787` instead. The
wrapper is not referenced by `wrangler.jsonc` and is never deployed.

Layout:

```
src/index.ts        host dispatch and the cron handler
src/content.ts      the content host (imports nothing from src/admin)
src/upload.ts       its one write: the zip sent to a one-time link
src/admin/          Access verification, request checks, API, MCP, serving the page
spa/                the admin page (Svelte), with its own package.json
src/shared/         slugs, paths, limits, storage and cleanup used by both;
                    client.ts is the API client, tools.ts the agent tools
migrations/         D1 schema
test/               vitest suite
```

Storage: D1 has one `items` row per slug plus a `drafts` table for bundle
uploads in progress and an `uploads` table for zips waiting to be published. R2
holds bundle files at `b/<slug>/<version>/<path>`, pastes at `p/<slug>` and those
zips at `u/<id>`. A daily cron deletes expired items, stale drafts and old uploads;
until it runs, an expired slug answers 410. Documents are in D1 alone: `docs`,
`doc_revisions`, and the search index in `doc_sections` and `docs_fts`. That last
is a virtual table, which `wrangler d1 export` can't export; D1 Time Travel covers it.

## Deployment

Pushing to `main` runs `.github/workflows/deploy.yml`: build the page,
typecheck, test, apply D1 migrations, deploy. Every push deploys the Worker,
whatever its commit type. Pull requests run `ci.yml` instead (`title`, `spa`,
`worker`) and never deploy. Actions are pinned by commit SHA and Dependabot
proposes updates monthly.

PRs are squash-merged with the PR title as the commit subject, so the title has
to be a conventional-commit subject; the `title` job checks it.
