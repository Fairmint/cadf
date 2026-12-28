/**
 * The built-in sample feed: a complete, synthetic feed that
 * `@fairmint/cadf/testing` publishes in the browser, with real signatures and
 * a real history log. The page reads it through `fetch`, exactly as it reads a
 * publisher on the web, so the first visit depends on no server.
 *
 * It runs in a web worker (`sampleWorker.ts`): signing weeks of items takes
 * long enough to freeze a page. This module is both ends of that worker, the
 * `SampleFeed` inside it and the `SampleClient` the page holds, joined by
 * plain messages.
 */
import type { FetchLike } from "@fairmint/cadf/consumer";
import type { TestFeed } from "@fairmint/cadf/testing";

/** Under a reserved name (RFC 2606): it exists only in the page, never on the web. */
export const SAMPLE_BASE_URL = "https://feed.example.test";

/** Snapshots the sample publishes, one a day: enough for a chart, few enough that a slow phone verifies them in seconds. */
export const SAMPLE_SNAPSHOTS = 21;

/** The metric the page's two buttons act on: a count, easy to read. */
export const SAMPLE_METRIC = "example.com/issuers_count";

/** What one of the page's two buttons did to the sample feed. */
export interface SampleChange {
  readonly kind: "tampered" | "corrected";
  readonly metric: string;
  /** The snapshot the value is in. */
  readonly asOf: string;
  /** The value the publisher had signed before the change. */
  readonly before: string;
  /** The value the feed serves now: altered without a signature, or signed again. */
  readonly after: string;
}

interface SampleResponse {
  readonly status: number;
  readonly headers: [string, string][];
  readonly body: string;
}

type SampleCall =
  | { readonly type: "fetch"; readonly url: string; readonly headers: Record<string, string> }
  | { readonly type: "tamper" }
  | { readonly type: "correct" };

interface Request {
  readonly id: number;
  readonly call: SampleCall;
}

type Reply =
  | { readonly id: number; readonly result: SampleResponse | SampleChange }
  | { readonly id: number; readonly error: string };

/** The part of a `Worker`, a worker's own scope or a `MessagePort` both ends use. */
export interface Port {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

/** The feed inside the worker, and the two changes the page can ask of it. */
export class SampleFeed {
  /** The id served altered now, if any. */
  private altered: string | null = null;

  constructor(private readonly feed: TestFeed) {}

  async fetch(url: string, headers: Record<string, string>): Promise<SampleResponse> {
    const response = await this.feed.fetch(url, { headers });
    return {
      status: response.status,
      headers: [...response.headers],
      body: await response.text(),
    };
  }

  /** Serves the newest value ten times larger, with the signature it had. */
  tamper(): SampleChange {
    const { item_id, value: before } = this.newest();
    const after = `${before}0`;
    this.altered = item_id;
    this.feed.tamper(item_id, (item) => ({ ...item, value: after }));
    return this.changed("tampered", before, after);
  }

  /**
   * Publishes a signed correction of the newest value. An altered item is
   * served as it was signed again first: with it the whole snapshot would fail its
   * checks, and the correction would wait with it.
   */
  async correct(): Promise<SampleChange> {
    if (this.altered !== null) this.feed.tamper(this.altered, (item) => item);
    this.altered = null;
    const before = this.newest().value;
    const after = String(BigInt(before) + 3n);
    await this.feed.correct(this.asOf(), SAMPLE_METRIC, after);
    return this.changed("corrected", before, after);
  }

  private newest() {
    const item = this.feed
      .items()
      .filter((i) => i.metric === SAMPLE_METRIC)
      .at(-1);
    if (item?.value === undefined) throw new Error("the sample feed has published nothing");
    return { item_id: item.item_id, value: item.value };
  }

  private asOf(): string {
    if (this.feed.lastAsOf === null) throw new Error("the sample feed has published nothing");
    return this.feed.lastAsOf;
  }

  private changed(kind: SampleChange["kind"], before: string, after: string): SampleChange {
    return { kind, metric: SAMPLE_METRIC, asOf: this.asOf(), before, after };
  }
}

/** Answers a page's calls from the feed `create` makes. Calls sent before it is ready wait. */
export function serveSample(port: Port, create: () => Promise<TestFeed>): void {
  const ready = create().then((feed) => new SampleFeed(feed));
  // Every call reports a failure itself.
  ready.catch(() => {});
  const answer = async (call: SampleCall) => {
    const sample = await ready;
    if (call.type === "fetch") return sample.fetch(call.url, call.headers);
    return call.type === "tamper" ? sample.tamper() : sample.correct();
  };
  port.addEventListener("message", ({ data }: MessageEvent<Request>) => {
    const { id, call } = data;
    answer(call).then(
      (result) => port.postMessage({ id, result } satisfies Reply),
      (e) => port.postMessage({ id, error: String(e) } satisfies Reply),
    );
  });
}

/** The sample feed as the page sees it: a `fetch`, and the two changes. */
export class SampleClient {
  private readonly waiting = new Map<
    number,
    { resolve: (result: never) => void; reject: (error: Error) => void }
  >();
  private next = 0;
  private stopped: Error | null = null;

  constructor(
    private readonly port: Port,
    private readonly terminate: () => void = () => {},
  ) {
    port.addEventListener("message", ({ data }: MessageEvent<Reply>) => {
      const call = this.waiting.get(data.id);
      this.waiting.delete(data.id);
      if ("error" in data) call?.reject(new Error(data.error));
      else call?.resolve(data.result as never);
    });
  }

  readonly fetch: FetchLike = async (url, init) => {
    const { status, headers, body } = await this.call<SampleResponse>({
      type: "fetch",
      url,
      headers: init.headers,
    });
    // A 304 carries no body, and `Response` refuses even an empty one.
    return new Response(status === 304 ? null : body, { status, headers });
  };

  tamper(): Promise<SampleChange> {
    return this.call({ type: "tamper" });
  }

  correct(): Promise<SampleChange> {
    return this.call({ type: "correct" });
  }

  /** Ends the sample: every call, waiting or later, fails with `reason`. */
  stop(reason = "the sample feed was closed"): void {
    if (this.stopped) return;
    this.stopped = new Error(reason);
    this.terminate();
    for (const { reject } of this.waiting.values()) reject(this.stopped);
    this.waiting.clear();
  }

  private call<T>(call: SampleCall): Promise<T> {
    if (this.stopped) return Promise.reject(this.stopped);
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.port.postMessage({ id, call } satisfies Request);
    });
  }
}

/** Starts a new sample feed in a worker of its own. */
export function openSample(): SampleClient {
  const worker = new Worker(new URL("./sampleWorker.ts", import.meta.url), { type: "module" });
  const client = new SampleClient(worker, () => worker.terminate());
  worker.addEventListener("error", () => client.stop("the sample feed could not start"));
  return client;
}
