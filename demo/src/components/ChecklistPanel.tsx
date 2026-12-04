import { LEDGER_CHECK_URL } from "../lib/canton";

const SPEC = "https://github.com/Fairmint/cadf/blob/main/spec/SPEC.md";
const VERIFY = "https://github.com/Fairmint/cadf/blob/main/spec/VERIFY.md";
const DAML = "https://github.com/Fairmint/cadf/blob/main/daml/README.md";

export function ChecklistPanel({ baseUrl }: { readonly baseUrl: string }) {
  return (
    <div className="stack">
      <p className="lead">
        A consumer that does these steps reads every value the publisher releases, knows each one is
        the publisher's, and never counts one twice.
      </p>
      <section className="card" aria-labelledby="required-title">
        <h2 id="required-title" className="card-title">
          Every poll
        </h2>
        <ol className="checklist">
          <li>
            <strong>Start from discovery.</strong> Store the publisher's base URL and the{" "}
            <code>feed_id</code> you follow, nothing else. Read{" "}
            <code>{baseUrl || "<base URL>"}/.well-known/canton-asset-feed.json</code> and take the
            feed, archive and key URLs from it (
            <a href={`${SPEC}#9-documents-and-routes`}>SPEC 9</a>).
          </li>
          <li>
            <strong>Poll once a day with the stored cursor.</strong> The first poll is{" "}
            <code>?since=start</code>; follow <code>next</code> while <code>has_more</code> is true.
            Send <code>If-None-Match</code> with the stored <code>ETag</code>: an idle poll is then
            one <code>304 Not Modified</code> (
            <a href={`${SPEC}#92-feed-pages-cursors-and-etag`}>SPEC 9.2</a>).
          </li>
          <li>
            <strong>Verify every item.</strong> Its Ed25519 signature under a discovery key valid at
            the anchor's record time, its Merkle inclusion in the anchor's root, and its
            methodology's hash. Check each new date against the archive: the snapshot root rebuilds
            and the item is the archive's item (<a href={VERIFY}>VERIFY</a>).
          </li>
          <li>
            <strong>
              Deduplicate on <code>item_id</code>.
            </strong>{" "}
            The same id with the same content is a replay: skip it. The same id with other content
            is a conflict: keep it out and report it; a publisher never serves two different items
            under one id (<a href={`${SPEC}#31-item-ids`}>SPEC 3.1</a>).
          </li>
          <li>
            <strong>Honour corrections.</strong> A verified item whose signed <code>replaces</code>{" "}
            names another item replaces it. A page's <code>supersessions</code> are not signed: they
            retire nothing on their own, and one no verified correction backs is worth a warning.
            The value for a date is each revision 1 item replaced by its latest correction (
            <a href={`${SPEC}#8-corrections`}>SPEC 8</a>).
          </li>
          <li>
            <strong>Store the cursor after the items.</strong> Write the new <code>next</code> (and
            the <code>ETag</code>) only once the items are stored. A failed poll leaves the cursor
            as it was, and retrying is safe because replays are skipped.
          </li>
          <li>
            <strong>Read held values for what they are.</strong> A held item repeats the last
            released value with its old <code>value_as_of</code>;{" "}
            <code>next_release_not_before</code> says when it may change (
            <a href={`${SPEC}#4-release-and-held-values`}>SPEC 4</a>).
          </li>
        </ol>
      </section>
      <section className="card" aria-labelledby="ledger-title">
        <h2 id="ledger-title" className="card-title" tabIndex={-1}>
          Check on Canton (not done by this page)
        </h2>
        <p>
          Each snapshot's Merkle root is anchored in a <code>CadfDeclaration</code> contract on
          Canton. The checks above use only what the publisher serves: they prove an item is
          committed in the root the feed names. Only reading the declaration on the ledger proves
          the publisher declared that root and the contract is still active. This page does not do
          that.
        </p>
        <p>
          Today that check needs Ledger API access as a party that sees the declarations: the
          publisher or one of the observer parties discovery lists (
          <a href={LEDGER_CHECK_URL}>VERIFY: Check a declaration on Canton</a>).
        </p>
        <ol className="checklist">
          <li>
            <strong>
              Vet the <code>cadf-declaration</code> DAR
            </strong>{" "}
            on your participant: its SHA-256 and package id are published with each release (
            <a href={DAML}>daml/README</a>
            ), and discovery names the package id the feed uses.
          </li>
          <li>
            <strong>Send the publisher your party id</strong> and ask to be added as an observer of
            its declarations.
          </li>
          <li>
            <strong>
              Run <code>cadf validate --ledger</code>
            </strong>{" "}
            with a Ledger JSON API token that acts as your party. For each snapshot it reads the
            declaration, checks that it is still active, and checks its fields against the archive
            and its update id and record time against the anchor.
          </li>
        </ol>
        <p className="hint">
          A route for parties that are not observers, through explicit disclosure, is planned. It is
          not available yet.
        </p>
      </section>
      <p className="hint">
        The <code>@fairmint/cadf</code> npm package is restricted for now; access is available on
        request. The specification and this page's source are in the{" "}
        <a href="https://github.com/Fairmint/cadf">Fairmint/cadf</a> repository.
      </p>
    </div>
  );
}
