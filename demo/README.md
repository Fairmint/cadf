# CADF reader demo

Live at <https://fairmint.github.io/cadf/>.

A public site that shows what a consumer of a CADF feed does: pull the feed, verify every item and
store it. It runs `@fairmint/cadf/consumer` in the browser and shows each step and each HTTP
request, then gives the code to do the same. It opens on a synthetic sample feed and reads any
public one: only what the feed serves to anyone, with no sign-in and no private data. The words it
uses are explained in [docs/concepts.md](../docs/concepts.md).

## The feeds it reads

| Choice | Link | What it reads |
| --- | --- | --- |
| Sample feed (synthetic) | none, or `?feed=sample` | Made-up numbers and dates: `createTestFeed` from `@fairmint/cadf/testing` publishes and signs three weeks of them in a web worker ([`src/lib/sample.ts`](src/lib/sample.ts)). The page needs no server for it, and checks it as it checks any feed |
| Live example | `?feed=example` (or `devnet`, in older links) | A live feed, by Fairmint, on Canton DevNet, a test network, as one example (`EXAMPLE_FEED` in [`src/lib/source.ts`](src/lib/source.ts)). It is empty when that feed was restarted |
| Any URL | `?feed=<base URL>` | Any publisher, over `http` or `https`. `?feed_id=` picks one feed when the publisher lists several |

Every other URL comes from the publisher's discovery document. The page never replaces one choice by
another on its own: a live feed that is empty or cannot be read says so, and an empty one offers the
sample as a button.

On the sample feed, two buttons show what verification is for. "Tamper with an item" serves the
newest value of one metric altered, with its old signature: the check fails, the altered copy is
rejected and the value stays. "Publish a correction" signs a new value for the same day: the value
updates, and its details lead back to the item it replaced. "Reset the sample" starts a new sample
feed and a new consumer.

| Part | What it shows |
| --- | --- |
| Metrics tab | One card per metric: the latest verified value and its history. Open one for the values by date, the checks and the item as served |
| Code tab | Code to copy, filled in with the feed on the page: Node.js, a browser, plain HTTP, a Canton ledger check, and `cadf validate` |
| Status button | What the reader holds, and each step it took, with its HTTP requests |

<details>
<summary>Each part in detail</summary>

**Metrics tab.** One card per metric: its latest verified value and a sparkline (a flow's spans each period's days, as its chart's bar does). A card opens the metric's chart, its values by date and, for each date, the release, the checks, the Canton anchor (as served, with who can check it on the ledger) and the item as served. A flow (SPEC 3.3) is charted as one bar per distinct period, as wide as the days it covers, with its period on the card, in the table and in the tooltip; a held period counts once (SPEC 9.6). A held value says why, from the item's `release` and `privacy.suppression`: frozen, a schedule that does not release that day, a flow's `min_contributors` gate, or a raised lag. A value that failed verification, failed its archive or is in conflict is marked "Not verified" and left out of the chart as a gap. A corrected value shows what it was and the item it replaced; a verified value served with another, altered copy says that the copy was rejected.

**Code tab.** Copy-paste code filled in with the feed on the page: a short [quickstart](examples/quickstart.mjs) that prints the newest verified value of each metric (with a flow's period), a [flows](examples/flows.mjs) example that reads each flow's distinct periods once (`flowPeriods`) and sums them (`sumFlow`), a [daily Node.js job](examples/cadf-consumer.mjs) (state in a file, newly verified items appended to JSONL, exit codes for cron), a [browser](examples/browser.mjs) version with its state in `localStorage`, the plain HTTP calls for any language, a [Canton ledger](examples/canton-ledger.mjs) check (through a participant's Ledger JSON API: the feed's head is active and holds the history log the feed serves, which commits to every snapshot. It has placeholders for the participant and party; the page itself cannot run it), and `cadf validate` with its on-ledger checks.

**Status button.** What the store holds (verified, with warnings, how many items are not verified, or that the feed has no items yet). It opens the consumer's steps, live, as `syncFeed` reports them through its `onEvent` hook: discovery, the feed and its signing keys, a poll following `next` while `has_more`, every item verified (schema, id, signature, inclusion, methodology, release, profile), the feed's history log rebuilt to its head's root and checked to extend every head an earlier poll saw, each archive date checked (each snapshot's entry and proofs against the log), the items stored (deduplicated on `item_id`) and the cursor stored, each with its HTTP requests. A held copy that did not pass is checked again on every poll, as `syncFeed` does. The last step, "Check on Canton", is not done by the page, which has no Canton node: it says who can check the feed's head on the ledger (`cadf validate --ledger`, or `--ledger --disclosure` for a party that is not an observer) and links to the Code tab's Canton ledger option, as the metric detail's anchor section does. "Check for new items" polls from the stored cursor; "Start over" starts a new consumer (and, on the sample, a new sample feed). A feed that cannot be read says why; one on another spec version names the version it serves and the one the page reads.

</details>

When a sync holds values back (`SyncResult.ok` is false), a notice above the metrics says so and lists
its `blocked` reasons; another names the items a feed's pages left out (`unserved`), and a third says
that the log lists a snapshot the pages have not served yet (`stale`). Whether the log itself is behind
Canton takes a ledger check, which the page does not make.

The page uses [Mantine](https://mantine.dev) components with their defaults and no custom CSS ([`src/theme.ts`](src/theme.ts) sets the colors).

## Run it locally

The site builds from this repository's source: Vite aliases `@fairmint/cadf` and its `consumer`,
`core` and `testing` entries to `../src`, so the page always runs the consumer as it is in this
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
bun run build               # dist/; DEMO_BASE_PATH=/cadf/ for a GitHub Pages project site
bun run preview             # serves dist/ on http://localhost:4173
```

Lint and formatting are the repository's (`bun run lint` at the root covers `demo/`).

The tests use the specification's example documents (`spec/examples/`, served by the consumer
tests' fake publisher in `test/consumer/publisher.ts`) and the sample feed, never live feed data.
They run every JavaScript example in `examples/` as the Code tab fills it in: the Node.js ones with `node`, in a
project whose `@fairmint/cadf` is this repository's source bundled with esbuild (the Canton ledger
one against a fake Ledger JSON API), and the browser one in-process. The quickstart and the flows example in [Read a feed](../docs/consuming.md) must be the same files.

## Deploy

[`.github/workflows/pages.yml`](../.github/workflows/pages.yml) typechecks and tests the site,
builds it, adds the JSON Schemas under `schema/0.3/` (where each schema's `$id` points) and deploys
it to GitHub Pages on every push to `main` (and on demand). Pages must first be enabled in the
repository settings with Source "GitHub Actions". The base path comes from Pages: `/<repo>/` on
`github.io`, `/` once a custom domain is set.

## Browsers and CORS

A browser reads a feed only when the publisher allows cross-origin reads. It sees an `ETag` only when
the publisher also lists it in `Access-Control-Expose-Headers`; without it the page says so, and the
repeat poll is a full request. `createFeedHandler(host, { cors: true })` sets both. A server-side consumer always gets the `ETag`, so its idle daily poll
is one `304 Not Modified`.
