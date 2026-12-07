# CADF consumer demo

Live at <https://fairmint.github.io/cadf/>.

A public site that shows what a consumer of a CADF feed does: pull the feed, verify every item and
store it. It runs `@fairmint/cadf/consumer` in the browser against a public feed and shows each step
and each HTTP request, then gives the code to do the same. It reads only what the feed serves to
anyone: no sign-in, no private data.

Built with [Mantine](https://mantine.dev) and its charts (Recharts), with no custom CSS.

| Part | What it shows |
| --- | --- |
| Metrics | One card per metric (and set of dimensions): the latest verified value and a sparkline. A card opens the metric's chart, its values by date and, for the picked date, the release (held state, next release), every check, the Canton anchor (as served) and the item as served. Only effective items count: verified, not in conflict, not replaced by a correction. |
| Verification (the status button) | The consumer's steps, live, as `syncFeed` reports them through its `onEvent` hook: discovery, the feed and its signing keys, a poll from `start` following `next` while `has_more`, every item verified (schema, id, signature, inclusion, methodology, release, profile), each archive date checked, the items stored (deduplicated on `item_id`), the cursor stored, each with its HTTP requests. "Poll again" polls from the stored cursor; "Re-read from start" shows replays skipped. Each run re-checks held copies that failed earlier, as `syncFeed` does. |
| Code | Copy-paste code filled in with the feed on the page: a ten-line [quickstart](examples/quickstart.mjs) that prints the newest verified value of each metric, a [daily Node.js job](examples/cadf-consumer.mjs) (state in a file, newly verified items appended to JSONL, exit codes for cron), a [browser](examples/browser.mjs) version with its state in `localStorage`, the plain HTTP calls for any language, and `cadf validate`. |

Every check uses what the publisher serves over HTTP. The page does not ask a Canton participant whether
a snapshot's declaration is on the ledger and still active; the drawer and the footer say so, and link to
[VERIFY: Check a declaration on Canton](../spec/VERIFY.md#check-a-declaration-on-canton).

The page opens on an example feed, Fairmint's on Canton DevNet (`EXAMPLE_FEED` in
[`src/lib/source.ts`](src/lib/source.ts)). Any other publisher is read with "Custom URL" or
`?feed=<base URL>` (`http` or `https`). `?feed_id=` picks one feed when the publisher's discovery
document lists several. Every other URL comes from the discovery document.

## Run it locally

The site builds from this repository's source: Vite aliases `@fairmint/cadf` and
`@fairmint/cadf/consumer` to `../src`, so the page always runs the consumer as it is in this
repository.

```sh
bun install                 # at the repository root (the consumer's dependencies; esbuild for the tests)
cd demo
bun install
bun run dev                 # http://localhost:5173
```

Checks (CI runs them in `.github/workflows/node.yml`, job `demo`, and before every deploy):

```sh
cd demo
bun run typecheck
bun run test
bun run build               # dist/ (~300 kB gzip of JS); DEMO_BASE_PATH=/cadf/ for a GitHub Pages project site
bun run preview             # serves dist/ on http://localhost:4173
```

Lint and formatting are the repository's (`bun run lint` at the root covers `demo/`).

The tests use the specification's example documents only (`spec/examples/`, served by the consumer
tests' fake publisher in `test/consumer/publisher.ts`), never live feed data. They run every
JavaScript example in `examples/` as the Code tab fills it in: the Node.js ones with `node`, in a
project whose `@fairmint/cadf` is this repository's source bundled with esbuild, and the browser one
in-process. The quickstart in the README and the consuming guide must be the same file.

## Deploy

[`.github/workflows/pages.yml`](../.github/workflows/pages.yml) typechecks and tests the site, builds
it and deploys it to GitHub Pages on every push to `main` (and on demand). Pages must first be enabled in the repository
settings with Source "GitHub Actions". The base path comes from Pages: `/<repo>/` on `github.io`, `/`
once a custom domain is set.

## Browsers and CORS

A browser reads a feed only when the publisher allows cross-origin reads. It sees an `ETag` only when
the publisher also lists it in `Access-Control-Expose-Headers`; without it the page says so, and the
repeat poll is a full request. `createFeedHandler(host, { cors: true })` sets both. A server-side consumer always gets the `ETag`, so its idle daily poll
is one `304 Not Modified`.
