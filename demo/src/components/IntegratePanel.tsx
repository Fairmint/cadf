import { browserSnippet, cliCommands, nodeConsumerScript } from "../lib/snippets";
import { CodeBlock } from "./ui";

export function IntegratePanel({
  baseUrl,
  feedId,
}: {
  readonly baseUrl: string;
  readonly feedId: string | null;
}) {
  return (
    <div className="stack">
      <p className="lead">
        Everything the integration tab does, as code to copy. The examples below are filled in with{" "}
        <code>{baseUrl}</code>
        {feedId ? (
          <>
            {" "}
            and the feed <code>{feedId}</code>
          </>
        ) : null}
        .
      </p>
      <section className="card" aria-labelledby="install-title">
        <h2 id="install-title" className="card-title">
          Install
        </h2>
        <CodeBlock
          language="sh"
          label="Install the package (Node.js 22 or later)"
          code="npm install @fairmint/cadf"
        />
        <p className="hint">
          The npm package is restricted for now: access is available on request. Its consumer entry
          point, <code>@fairmint/cadf/consumer</code>, has no Node.js built-in in its graph, so the
          same code runs in a browser, a worker or Node.js. Its only runtime dependencies are{" "}
          <code>@noble/hashes</code> and <code>@noble/curves</code>.
        </p>
      </section>
      <section className="card" aria-labelledby="node-title">
        <h2 id="node-title" className="card-title">
          A complete consumer (Node.js)
        </h2>
        <p>
          Run it once a day. It keeps the cursor and the item store in{" "}
          <code>cadf-data/state.json</code>, keyed by base URL and <code>feed_id</code>, and appends
          each item to <code>cadf-data/items.jsonl</code> once it verifies, with its{" "}
          <code>item_id</code> and <code>replaces</code>; a copy that failed on a network error is
          checked again on every run and written when it passes. It exits 1 while an item fails a
          check, a held copy is not verified yet, or an id is served with two different contents,
          and 2 when the feed cannot be read (the cursor is then unchanged). The store never drops a
          copy, so an item that is invalid for good (a bad signature, a tampered value) or an id in
          conflict keeps every later run at exit 1, naming it, until the publisher resolves it and
          the entry for that feed is removed from <code>state.json</code>.
        </p>
        <CodeBlock
          language="js"
          label="cadf-consumer.mjs"
          code={nodeConsumerScript(baseUrl, feedId)}
        />
      </section>
      <section className="card" aria-labelledby="browser-title">
        <h2 id="browser-title" className="card-title">
          In a browser
        </h2>
        <p>
          The same steps in one <code>syncFeed</code> call, with the state in{" "}
          <code>localStorage</code>. Like the Node script, each run checks again the held copies
          that failed earlier (say on a network error), so they verify once the publisher answers.
        </p>
        <CodeBlock language="js" label="Browser module" code={browserSnippet(baseUrl, feedId)} />
      </section>
      <section className="card" aria-labelledby="cli-title">
        <h2 id="cli-title" className="card-title">
          Check a feed from the command line
        </h2>
        <p>
          <code>cadf validate</code> runs every check this page runs, over the whole history, and
          exits 0 only when all pass. <code>--ledger</code> adds the on-ledger check of each
          declaration, which this page does not do, for a party that can read them.
        </p>
        <CodeBlock language="sh" label="cadf validate" code={cliCommands(baseUrl, feedId)} />
      </section>
    </div>
  );
}
