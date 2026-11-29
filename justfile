# Show available recipes
default:
    @just --list

# Local Worker on localhost:8787 with Cloudflare Access simulated (see README)
dev: build-spa (migrate "--local")
    bunx wrangler dev scripts/dev-entry.ts --var ACCESS_TEAM_DOMAIN:dev.invalid --var ACCESS_AUD:dev

# The admin page alone, rebuilt as you edit, against `just dev` for its API
dev-spa:
    cd spa && bun install --frozen-lockfile && bun run dev

# Build the admin page into spa/dist, which the Worker serves and the plugin ships
build-spa:
    cd spa && bun install --frozen-lockfile && bun run build

# Run the test suites: the Worker's, the CLI's and the page's
test *args: build-spa
    bunx vitest run {{args}}
    bun test cli
    cd spa && bun test

# Typecheck the Worker, the CLI and the page
check:
    bunx tsc --noEmit
    bunx tsc --noEmit -p cli
    cd spa && bun install --frozen-lockfile && bun run check

# Compile the CLI into a single binary at dist/share
build-cli:
    bun build --compile cli/main.ts --outfile dist/share

# Build the Tracon plugin archive into dist/, for this machine or a named target
plugin-pack target="": build-spa
    scripts/plugin-pack.sh {{target}}

# Apply D1 migrations: `just migrate` for production, `just migrate --local` for dev
migrate target="--remote":
    bunx wrangler d1 migrations apply share {{target}}

# Deploy by hand. CI deploys on push to main; this is the break-glass path.
deploy: check test migrate
    bunx wrangler deploy
