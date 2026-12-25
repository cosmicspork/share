# share

A personal publishing service on one Cloudflare Worker. It hosts three kinds of
thing under short slugs:

| Kind       | What it is                           | `https://go.joshbowen.net/<slug>`                 |
| ---------- | ------------------------------------ | ------------------------------------------------- |
| **bundle** | a folder with a root `index.html`    | redirects to `/<slug>/`, which serves the folder   |
| **paste**  | text or markdown, up to 1 MiB        | an escaped viewer; `/<slug>/raw` is `text/plain`   |
| **link**   | a redirect to an `http(s)` URL       | a 302 to the target                                |

Two hostnames, one Worker:

- `go.joshbowen.net` is public and read-only (GET and HEAD). It sets no
  cookies and has no index.
- `go-admin.joshbowen.net` has the JSON API under `/api/` and the admin page
  at `/`. It sits behind Cloudflare Access.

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
- **Expiry** is Never, a preset, or Custom: a duration (`36h`, `2w`) or a date
  and time (`2026-12-11 09:00`, local), shown back as the moment it comes to.
- **Waiting for you** appears above the list when an agent has asked for a
  write over [MCP](#mcp) that needs your approval.
- **On a phone** the page installs to the home screen, and a + in the corner
  opens the three kinds. Installed on Android it is also a share target:
  sharing a link from another app opens New link with it filled in. iOS has no
  share targets for web apps.

[`@tracon/ui`]: https://github.com/cosmicspork/tracon/tree/main/packages/ui

## MCP

`https://go-admin.joshbowen.net/mcp` serves MCP over streamable HTTP, behind
the same Access check as the API, and not on the public host. Its tools are
`list`, `show`, `publish_bundle`, `publish_paste`, `publish_link`, `update` and
`delete`, as in the [Tracon plugin](#agent-tools), except that content is always
sent in the call: nothing is read from a machine's disk. A request is at most
16 MiB, so publish a larger bundle with the CLI. There are no sessions and no
event stream.

Everything published is public, and an MCP client may run a tool without asking
anyone. So a write runs at once only when it comes from the service token named
by `TRACON_CLIENT_ID` in `wrangler.jsonc`, because a Tracon node asks you first.
A write from any other caller, or from all of them while that variable is empty,
answers `"state": "pending"` and changes nothing until you approve it on the
admin page:

- Only a person signed in through Access can approve. A service token gets a 403.
- An approval applies to the item as it was when the write was asked for. If the
  item has changed since, nothing is written and the request is dropped.
- At most 50 writes wait at a time, and each is dropped after 7 days.

This guards `/mcp` only. A service token that can reach `/mcp` can also call
`/api`, which asks nobody, so give one only to a client you trust with that.

### Connecting Tracon

1. In Zero Trust, create a service token for the node and include it in the admin
   application's **Service Auth** policy.
2. A Tracon `[[mcp_server]]` sends one header, so let Access read the token from
   one: set `read_service_tokens_from_header` to `Authorization` on the
   application, [through the API][single-header]. The two-header form the CLI uses
   keeps working.
3. Set `TRACON_CLIENT_ID` in `wrangler.jsonc` to the token's client id, and deploy.
   The id is not a secret.
4. Store the token on the node, as the JSON that header carries:

   ```toml
   # share-mcp.toml, mode 600, then: tracon credential import share-mcp.toml
   [credentials.share-mcp]
   channels = ["personal"]
   [credentials.share-mcp.env]
   TOKEN = '{"cf-access-client-id": "xxxxxxxx.access", "cf-access-client-secret": "xxxxxxxx"}'
   ```

5. Remove the share plugin, since a plugin and a server can't share a name, and
   add to `node.toml`:

   ```toml
   [[mcp_server]]
   name = "share"
   url = "https://go-admin.joshbowen.net/mcp"
   channels = ["personal"]
   credential = "share-mcp"
   header = "Authorization"
   allow = ["list", "show"]
   ask = ["publish_*", "update", "delete"]
   ```

   The tools keep their names, such as `share__list`. Keep every write under
   `ask`: share doesn't ask again for this token. The cards show the call's exact
   arguments in place of the plugin's preview.

[single-header]: https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/#authenticate-with-a-single-header

## Tracon plugin

The same page runs inside a [Tracon](https://github.com/cosmicspork/tracon)
node, under Plugins. The node serves the page itself and hands its `api/`
requests to `share serve` (the CLI binary, started by the node), which passes
each one to the admin host with an Access service token the node lends to that
one request. The token lives in the node's credential store, not in the
plugin's environment or on disk.

```toml
# share.toml, mode 600, then: tracon credential import share.toml
[credentials.share]
channels = ["personal"]
[credentials.share.env]
CF_ACCESS_CLIENT_ID = "xxxxxxxx.access"
CF_ACCESS_CLIENT_SECRET = "xxxxxxxx"
# SHARE_ADMIN_URL = "http://127.0.0.1:8787"   # another admin host, e.g. `just dev`
```

```sh
tracon plugin add cosmicspork/share --channel personal   # then allow its install card
```

Framed by the node the page cannot be installed or open a new tab, so there it
has no Open button. Where the node's frame does not let a page write the
clipboard, the page shows the URL to copy by hand instead. Uploading a file over
1 MiB needs Tracon 0.65 or later, whose page request limit is 16 MiB. `just plugin-pack` builds the archive for this machine;
`tracon plugin add ./dist/share-<version>-<target>.tar.gz` installs that build
on a scratch node.

### Agent tools

Under a node, agents get share's tools too, mostly to make something reachable
outside Tracon: a report or page as a public bundle, a paste, a short link.

| Tool | What it does |
| ---- | ------------ |
| `share__list`, `share__show` | Read the library: kind, public URL, title, size, expiry. Answer at once. |
| `share__publish_bundle` | Publish a static site, with `index.html` at the root, from files written in the call (text as written, binary as base64) or [read from the node's host](#publishing-files-from-the-nodes-host). |
| `share__publish_paste` | Publish text or Markdown, written in the call or read from a file on the node's host. |
| `share__publish_link` | Publish a short link to an `http(s)` URL. |
| `share__update` | Change a title, expiry (`"never"` clears it) or a bundle's sandbox. |
| `share__delete` | Delete an item. |

Every write is `consequential` in the manifest, so the node asks the operator on a
card for each call, and no allow rule skips that. The card shows share's preview:
that the result is public, the URL it lands at, what it replaces (a taken slug is
refused unless the call says `replace`), the bundle's files and the start of its
`index.html`, or the fields an update changes. The approved call is applied
against that preview: if the item at the slug changed after the card was shown,
nothing is written and the call fails as stale. `share serve` also refuses any
write whose caller context carries no approval. Each call is made with the
credential lent to it, as the page's requests are.

The manifest declares each tool's `description` and `input_schema`, so the node
lists the tools without starting share. That needs Tracon 0.69 or later.

### Publishing files from the node's host

Writing every file into a call does not scale past a few kilobytes: a mockup
with embedded fonts is hundreds of kilobytes of base64 to retype. So
`publish_bundle` also takes a file by path (`files[].source_path` in place of
`content`) or a whole directory (`source_dir`, every regular file under it at
its relative path, skipping dotfiles and symlinks as the CLI does), and
`publish_paste` takes `source_path` in place of `content`.

A path names a file on the machine `share serve` runs on, not in the caller's
sandbox, and what it publishes is public. So it is off until the operator lists
the directories it may read from, in the plugin's `plugin.toml` in the
channel's data directory (`<state>/plugins/data/share/<channel>/plugin.toml`,
read at each call, so no restart is needed):

```toml
publish_roots = ["/home/me/src", "/tmp/claude-1000"]
```

With none listed, or the file unreadable, a path is refused and the refusal
names the setting. A path is accepted only once symlinks and `..` are resolved
and it lies under a root; a symlink out of a root, a directory where a file is
wanted, a FIFO or a device is refused, and a bundle's limits are checked
against the files' sizes before any is read.

The card lists each file read from the host with its source path, size and
SHA-256, and the preview token carries one digest over them all. The approved
call reads the files once more, checks that digest, and uploads exactly the
bytes it checked; if a file changed, appeared or went away since the card was
shown, nothing is published and the call fails as stale, so the agent asks
again for a fresh card. A call that names a path but whose approval carries no
preview token (a node that skipped the preview) is refused.

## CLI

```sh
share ./my-report/                 # bundle: a directory, or a single .html file
share paste notes.md               # paste a file (.md is detected)
git diff | share paste --type diff # paste stdin
share link https://github.com/cosmicspork gh
share ls [--kind bundle|paste|link]
share rm <slug>
share open <slug>
```

Flags: `--slug`, `--title`, `--expires 7d` (`s`, `m`, `h`, `d`, `w`),
`--replace`, and for bundles `--no-sandbox`.

The published URL is the only thing written to stdout, so it pipes:
`share ./report | pbcopy`. Errors go to stderr with a non-zero exit code.

Things worth knowing:

- A slug that exists is refused without `--replace`. A replace is a full
  overwrite: title and expiry come from the new command, not the old item.
- Bundles skip dotfiles and do not follow symlinks.
- Bundles are served with `Content-Security-Policy: sandbox allow-scripts
  allow-popups allow-forms allow-modals` unless published with `--no-sandbox`.
  Sandboxed pages run scripts but get an opaque origin, so no `localStorage`,
  cookies or same-origin `fetch`. Use `--no-sandbox` only for pages you wrote.

Build the binary with `just build-cli` (output: `dist/share`), or run it
directly with `bun cli/main.ts`.

Credentials are an Access service token, from the environment or from
`~/.config/share/config.toml`:

```sh
export SHARE_ACCESS_CLIENT_ID=xxxxxxxx.access
export SHARE_ACCESS_CLIENT_SECRET=xxxxxxxx
```

```toml
# ~/.config/share/config.toml -- every key is optional; the environment wins
admin_url     = "https://go-admin.joshbowen.net"
client_id     = "xxxxxxxx.access"
client_secret = "xxxxxxxx"
```

`cli/client.ts` is the HTTP client on its own, with no dependency on the CLI,
the filesystem or the environment, for use from other tools.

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
| `GET /api/pending`                                 | writes asked for over MCP that wait for approval  |
| `POST /api/pending/<id>/approve`                   | a signed-in person only                           |
| `DELETE /api/pending/<id>`                         | discards it                                       |

Common fields: `slug`, `title`, `replace`, and either `expires_in` (seconds or
`"7d"`) or `expires_at` (ISO 8601; `null` clears it in a PATCH).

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
4. **Service token for the CLI.** Create one under Access > Service Auth, and
   add a second policy to the application with the action **Service Auth**
   that includes that token. Keep the client id and secret for the CLI
   configuration above.
5. **Repository secrets.** `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
   The token has to be able to deploy Workers with custom domains on the
   `joshbowen.net` zone and to edit D1 (migrations run in CI) and R2.
6. **Deploy.** Merge to `main`. CI applies the D1 migrations and then runs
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
just build-spa  # spa/dist, which the Worker serves and the plugin ships
just test       # the Worker (vitest, in the Workers runtime), the CLI and the page
just check      # typecheck the Worker, the CLI and the page
just build-cli  # dist/share
just plugin-pack  # dist/share-<version>-<target>.tar.gz, the Tracon plugin archive
just migrate    # apply D1 migrations to production (--local for the dev database)
just deploy     # break-glass: check, test, migrate, deploy
```

`just dev` runs the real Worker behind `scripts/dev-entry.ts`, a wrapper that
stands in for Cloudflare Access on one port: `/`, `/api/*`, `/mcp` and the page's files
go to the admin host with a freshly signed token, every other path goes to the
content host.
The Worker's own token verification still runs. Point the CLI at it with
`SHARE_ADMIN_URL=http://localhost:8787`. Printed URLs name the production
host; open them on `localhost:8787` instead. The wrapper is not referenced by
`wrangler.jsonc` and is never deployed.

Layout:

```
src/index.ts        host dispatch and the cron handler
src/content.ts      the content host (imports nothing from src/admin)
src/admin/          Access verification, request checks, API, MCP, serving the page
spa/                the admin page (Svelte), with its own package.json
src/shared/         slugs, paths, limits, storage and cleanup used by both;
                    tools.ts is the agent tools, for /mcp and the plugin
migrations/         D1 schema
cli/                the share CLI; client.ts is the reusable HTTP client,
                    serve.ts and contract.ts the Tracon plugin's process,
                    tools.ts its tools over sources.ts, files read from its host
tracon-plugin.toml  the plugin's manifest
test/               vitest suite
```

Storage: D1 has one `items` row per slug plus a `drafts` table for bundle
uploads in progress and a `pending` table for writes that wait for approval,
whose arguments are in R2 at `pending/<id>`. R2 also holds bundle files at `b/<slug>/<version>/<path>` and
pastes at `p/<slug>`. A daily cron deletes expired items, stale drafts and old pending writes;
until it runs, an expired slug answers 410.

## Deployment

Pushing to `main` runs `.github/workflows/deploy.yml`: build the page,
typecheck, test, apply D1 migrations, deploy. Every push deploys the Worker,
whatever its commit type. Pull requests run `ci.yml` instead (`title`, `spa`,
`worker`) and never deploy. Actions are pinned by commit SHA and Dependabot
proposes updates monthly.

The CLI and the plugin are versioned separately by `release.yml`:
[release-please](https://github.com/googleapis/release-please) keeps a release
PR open from the conventional-commit history, and merging it tags the release
and attaches the plugin archive for each target with `checksums.txt`. PRs are
squash-merged with the PR title as the commit subject, so the title has to be
a conventional-commit subject; the `title` job checks it.
