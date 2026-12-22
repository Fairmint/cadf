/** The web worker that publishes and serves the sample feed (`sample.ts`). */
import { createTestFeed } from "@fairmint/cadf/testing";
import { SAMPLE_BASE_URL, SAMPLE_DAYS, serveSample } from "./sample";

serveSample(self, () => createTestFeed({ days: SAMPLE_DAYS, baseUrl: SAMPLE_BASE_URL }));
