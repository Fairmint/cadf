/**
 * `@fairmint/cadf/sinks`: append verified items to a CSV or JSONL file
 * (Node.js). Both are `ItemSink`s, the interface of `@fairmint/cadf/consumer`:
 *
 *     const sink = await jsonlFileSink("items.jsonl");
 *     const { newlyEffective } = await feed.sync();
 *     await sink.write(newlyEffective); // items first, then save feed.toJSON()
 *
 * @module @fairmint/cadf/sinks
 */
export { csvFileSink, jsonlFileSink } from "./files.js";
