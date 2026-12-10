// Preloaded by examples.ts (node --import): sends the example
// publisher's requests (https://feed.example.com) to the test's local server,
// and the ledger example's placeholder participant to a fake Ledger JSON API.
const origin = process.env.CADF_TEST_ORIGIN;
const ledger = process.env.CADF_TEST_LEDGER_ORIGIN;
const platform = globalThis.fetch;
if (origin)
  globalThis.fetch = (url, init) => {
    let target = String(url).replace("https://feed.example.com", origin);
    if (ledger) target = target.replace("https://YOUR-PARTICIPANT.example.com", ledger);
    return platform(target, init);
  };
