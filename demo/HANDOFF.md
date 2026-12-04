# Handoff: CADF demo redesign (work in progress)

Delete this file before opening the pull request.

Branch: `claude/confident-bardeen-go4nvk` in `Fairmint/cadf`. The work is in `demo/` only.

## What was asked

The owner said the demo (`demo/`) looks bad: busy, too many words, colours and badges, hard to read.
They want:

- Professional and clean, with code that stays minimal and easy to read (this is a public example).
- An off-the-shelf look as much as possible. No private packages (no Fairmint UI): the repository is
  public.
- Very few words and icons. Show what a person wants to see first, and let them drill in for detail.
- The feed is a daily time series, so chart it.

## Decisions made

- **UI library: Mantine** (`@mantine/core`, `@mantine/hooks`, `@mantine/charts` 9.8.1, with
  `recharts` 3.10.1). Public, MIT, polished defaults, built-in dark mode, charts included. No custom
  CSS file. Versions are pinned exactly and at least two weeks old (9.8.1 is from 15 Nov 2026; 9.9.0
  came out 4 Dec 2026 and is too new). Already in `demo/package.json` and `demo/bun.lock`.
- **Information architecture**:
  - Header: `CADF Canton Asset Data Feed` on the left, a DevNet / MainNet / Custom URL segmented control
    on the right. Custom shows a URL input with a Load button. MainNet shows one "not live yet" alert.
  - Feed title line: feed title, then `publisher · network · latest snapshot <date>`, and one status
    button on the right ("25 items verified", "Verified with warnings", "Verification failed"). It
    opens the verification drawer.
  - Two tabs: **Metrics** (default) and **Code**.
  - Metrics: a grid of cards, one per metric: name, latest value, "as of" date (or "Held since"), and
    a sparkline. Clicking a card opens a modal with a full area chart, a table of values by date,
    and, for the picked date, an accordion: Release, Checks, Anchor on Canton, Item as served (raw JSON).
  - Verification drawer: the seven consumer steps as a Mantine `Timeline` (one summary line each;
    "Details" expands the HTTP requests and notes), plus Poll again / Re-read from start / Start over.
    This keeps the demo's purpose (showing what a consumer does) behind one click.
  - Code tab: a segmented control (Node.js / Browser / Command line) shows one code block at a time,
    with a copy button, one sentence of context, and the install line.
  - Footer: one sentence and three links (Specification, Consuming guide, Source).
- **Dropped** to cut words: the long intro, the "Feeds this publisher lists" card (a `Select` appears
  only when discovery lists several feeds), the separate Checklist tab (the footer links to
  `docs/consuming.md` instead), the run history, and the per-snapshot report grouping.
- **Kept unchanged** (tested): `src/lib/session.ts` (the consumer run, apart from the one added
  method below), `src/lib/source.ts`, `src/lib/snippets.ts`, `examples/cadf-consumer.mjs`.

## Done so far (not committed until this handoff)

- Deleted `src/styles.css`, `src/components/{ui,ReportsPanel,RunPanel,ChecklistPanel,IntegratePanel,FeedPicker}.tsx`, `src/lib/reports.ts`.
- `src/main.tsx`: `MantineProvider` (`primaryColor: "indigo"`, `defaultRadius: "md"`,
  `defaultColorScheme="auto"`), the Mantine core and charts stylesheets.
- `src/App.tsx`: the layout above. URL state (`?feed=`, `?feed_id=`, `#metrics` / `#code`) is kept.
- `src/lib/useConsumer.ts`: a hook that owns the `ConsumerSession` lifecycle (taken out of the old App).
- `src/lib/series.ts`: `buildSeries(points, methodologies)` turns the effective records into one
  series per metric and dimension set, one point per date (a correction wins), in the methodology's
  metric order.
- `src/lib/session.ts`: added `effectiveRecords()` (records whose item is effective in the store).
- `src/lib/format.ts`: added `formatDate` (`Dec 3, 2026`, UTC) and `compactValue` (chart axis).
- `src/lib/tabs.ts`: tabs are now `metrics` and `code`.
- `src/components/MetricCard.tsx`, `MetricDetail.tsx`, `VerifyDrawer.tsx`, `CodePanel.tsx`: new.

## Remaining work

1. **Fix the typecheck error** in `src/components/MetricDetail.tsx`: `bg={... : undefined}` on
   `Table.Tr` fails under `exactOptionalPropertyTypes`. Spread it conditionally, or use Mantine's
   `Table.Tr` `data-selected` / `selectedRow` styling instead.
2. **Format**: run `bunx biome format --write demo` (App, CodePanel and MetricDetail need it).
   `demo/test/snippets.test.ts` lines 37 and 41 report `noUselessStringRaw`; check whether that is
   already failing on `main` before touching it.
3. **Tests** (`cd demo && bun run test`, after `bun run build` at the repository root, which
   `consumer-script.test.ts` needs):
   - `test/session.test.ts` imports the deleted `src/lib/reports.ts` (three tests use
     `buildReport` / `failedSnapshots`). Rewrite them against `effectiveRecords()`, the records'
     `archiveProblems` and `buildSeries`; keep what they prove (an archive failure fails every
     item of that date; "archive not read" is reported as such).
   - `test/lib.test.ts` tabs test expects `#reports` / `#integrate`: update to `#metrics` / `#code`.
   - Add tests for `buildSeries` (grouping, a correction winning its date, methodology order,
     dimensions in the name) and for `formatDate` / `compactValue`.
4. **Look at it in a browser**, light and dark, desktop and phone width, against the live DevNet
   feed (it is reachable from a cloud session's Chromium through the proxy; a Playwright script that
   passes `HTTPS_PROXY` as `proxy` and sets `ignoreHTTPSErrors` worked). Check: the card grid, the
   modal (chart, table, accordion), the drawer, the Code tab, the MainNet and custom-URL states, a
   bad URL, and a failing feed. Tune spacing until it reads calmly; cut any word that does not earn
   its place.
5. **Bundle size**: Mantine + Recharts is heavier than the old page. Check `bun run build` output; if
   the chart chunk is large, `React.lazy` the modal. Acceptable for a demo, but note it.
6. **Docs**: update `demo/README.md` (the tab table describes the old four tabs) and add a line to
   `CHANGELOG.md` only if the repository logs demo changes there (check history).
7. Run the full checks: `bun run lint` at the root; in `demo/`: `bun run typecheck`, `bun run test`,
   `bun run build`. Then open a draft pull request.

## Data notes (live DevNet, 4 Dec 2026)

- Base URL `https://apiv2.dev.fairmint.co/cadf`, one feed `fairmint-equity`, one signing key.
- 25 items over 4 dates (30 Nov to 3 Dec), 7 daily metrics. The methodology also lists two
  quarterly metrics (`equity/valuation_usd`, `equity/holders_count`) not yet served; when they are,
  their cards will mostly read "Held since …", which is correct (SPEC 4.2).
- Metric names come from the methodology description's lead ("Companies onboarded: …"), via
  `describeMetric` in `src/lib/format.ts`.
- Several metrics are a flat 0 so far; the sparkline then draws a flat line, which is fine.
