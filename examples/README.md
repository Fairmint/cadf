# Examples

| Example | Shows | Run it |
| --- | --- | --- |
| [`publisher-service/`](publisher-service/) | The files `cadf serve` needs: a methodology, a profile and a sources module, for coffee in a warehouse | [The quickstart](../docs/publishing.md#quickstart) |
| [`publish-and-serve.ts`](publish-and-serve.ts) | The whole loop in one file: publish a week, serve it, read it back | `node examples/publish-and-serve.ts` |
| [`kms-signer.ts`](kms-signer.ts) | A signing key that never leaves a key service (AWS KMS) | [Keep the key in a KMS](../docs/deploying.md#keep-the-key-in-a-kms) |
| [`monthly.ts`](monthly.ts) | A monthly release from your own scheduler | [Release cadences](../docs/publishing.md#release-cadences) |

Readers, in [`demo/examples/`](../demo/examples/):

| Example | Shows |
| --- | --- |
| [`quickstart.mjs`](../demo/examples/quickstart.mjs) | The newest verified value of each metric |
| [`flows.mjs`](../demo/examples/flows.mjs) | Reading and summing flows by period |
| [`cadf-consumer.mjs`](../demo/examples/cadf-consumer.mjs) | A scheduled job: state in a file, new items appended, exit codes for cron |
| [`browser.mjs`](../demo/examples/browser.mjs) | A browser reader, with its state in `localStorage` |
| [`canton-ledger.mjs`](../demo/examples/canton-ledger.mjs) | Confirming a feed's head on Canton |

From a checkout, run `bun install && bun run build` first: the examples import the built package. `node` runs the `.ts` files
as they are from Node.js 24.
