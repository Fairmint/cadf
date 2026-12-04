// Preloaded by consumer-script.test.ts (node --import): sends the example
// publisher's requests (https://feed.example.com) to the test's local server.
const origin = process.env.CADF_TEST_ORIGIN;
const platform = globalThis.fetch;
if (origin)
  globalThis.fetch = (url, init) =>
    platform(String(url).replace("https://feed.example.com", origin), init);
