/** The web worker that publishes and serves the sample feed (`sample.ts`). */
import { createTestFeed } from "@fairmint/cadf/testing";
import { SAMPLE_BASE_URL, SAMPLE_SNAPSHOTS, serveSample } from "./sample";

serveSample(self, () => createTestFeed({ snapshots: SAMPLE_SNAPSHOTS, baseUrl: SAMPLE_BASE_URL }));
