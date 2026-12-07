# CADF consumer demo

A public site that shows what a consumer of a CADF feed does: pull the feed, verify every item and
store it. It runs `@fairmint/cadf/consumer` in the browser against a public feed and shows each step
and each HTTP request, then gives the code to do the same. It reads only what the feed serves to
anyone: no sign-in, no private data.

| Part | What it shows |
| --- | --- |
| Metrics tab | One card per metric: its latest verified value and a sparkline. A card opens the metric's chart, its values by date and, for each date, the release, the checks, the Canton anchor (as served, with who can check it on the ledger) and the item as served. A value that failed verification, failed its archive or is in conflict is marked "Not verified" and left out of the chart as a gap. |
| Code tab | [`examples/cadf-consumer.mjs`](examples/cadf-consumer.mjs), a complete Node.js consumer (cursor and store in a file keyed by base URL and `feed_id`, JSONL output with `item_id` and `replaces`), a browser snippet (`syncFeed`), and `cadf validate` with its on-ledger checks. |
| Status button | What the store holds (verified, with warnings, or how many items are not verified). It opens the consumer's steps: discovery, the feed and its signing keys, a poll following `next` while `has_more`, every item verified (schema, id, signature, inclusion, methodology, release, profile), each archive date checked, the items stored (deduplicated on `item_id`) and the cursor stored, each with its HTTP requests. A held copy that did not pass is checked again on every poll, as `syncFeed` does. The last step, "Check on Canton", is not done by the page: it says who can read each declaration on the ledger (`cadf validate --ledger`, or `--ledger --disclosure` for a party that is not an observer). "Poll again" polls from the stored cursor; "Start over" starts a new consumer. |

The page uses [Mantine](https://mantine.dev) components with their defaults and no custom CSS.

The publisher is picked with `?feed=`: `devnet` (the default, `https://apiv2.dev.fairmint.co/cadf`),
`mainnet` (not live yet) or any base URL (`http` or `https`). `?feed_id=` picks one feed when the
publisher's discovery document lists several. Every other URL comes from the discovery document.

## Run it locally

The site builds from this repository's source: Vite aliases `@fairmint/cadf/consumer` to
`../src/consumer`, so no npm login is needed.

```sh
bun install                 # at the repository root (the consumer's @noble dependencies)
cd demo
bun install
bun run dev                 # http://localhost:5173
```

Checks (CI runs them in `.github/workflows/node.yml`, job `demo`):

```sh
bun run build               # at the repository root first: the tests run the example script against dist/
cd demo
bun run typecheck
bun run test
bun run build               # dist/; DEMO_BASE_PATH=/cadf/ for a GitHub Pages project site
bun run preview             # serves dist/ on http://localhost:4173
```

Lint and formatting are the repository's (`bun run lint` at the root covers `demo/`).

The tests use the specification's example documents only (`spec/examples/`), never live feed data.

## Deploy

[`.github/workflows/pages.yml`](../.github/workflows/pages.yml) builds the site and deploys it to
GitHub Pages on every push to `main` (and on demand). Pages must first be enabled in the repository
settings with Source "GitHub Actions". The base path comes from Pages: `/<repo>/` on `github.io`, `/`
once a custom domain is set.

## Browsers and CORS

A browser reads a feed only when the publisher allows cross-origin reads. It sees an `ETag` only when
the publisher also lists it in `Access-Control-Expose-Headers`; without it the page says so, and the
repeat poll is a full request. A server-side consumer always gets the `ETag`, so its idle daily poll
is one `304 Not Modified`.
