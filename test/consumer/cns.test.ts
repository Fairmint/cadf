/** CNS discovery (SPEC.md 9.1) against a fake Scan answer and the fake publisher. */
import { describe, expect, it } from "vitest";
import {
  ConsumerError,
  discoverByCns,
  type FetchLike,
  followFeed,
  lookupCnsEntry,
} from "../../src/consumer/index.js";
import { BASE, fakePublisher } from "./publisher.js";

const SCAN = "https://scan.example.net/api/scan";
const NAME = "example-registry.unverified.cns";
const PARTY = "example-publisher::1220<namespace>";
const DISCOVERY_URL = `${BASE}/.well-known/canton-asset-feed.json`;

function scanEntry(entry: Record<string, unknown> = {}) {
  return {
    entry: {
      contract_id: "00abc",
      user: PARTY,
      name: NAME,
      url: DISCOVERY_URL,
      description: "CADF feeds",
      expires_at: "2099-01-01T00:00:00Z",
      ...entry,
    },
  };
}

interface Answer {
  status: number;
  body: unknown;
}

/** The fake publisher, plus a Scan that gives `answer` for any request to it. */
function withScan(
  answer: Answer,
  requested: string[] = [],
  publisher = fakePublisher(),
): FetchLike {
  return async (url, init) => {
    if (!url.startsWith("https://scan.example.net")) return publisher.fetch(url, init);
    requested.push(url);
    return {
      status: answer.status,
      headers: { get: () => null },
      text: async () => JSON.stringify(answer.body),
    };
  };
}

describe("discoverByCns", () => {
  it("resolves the name through Scan and returns the entry's discovery document", async () => {
    const requested: string[] = [];
    const fetch = withScan({ status: 200, body: scanEntry() }, requested);
    const found = await discoverByCns(NAME, SCAN, { fetch });
    expect(requested).toEqual([`${SCAN}/v0/ans-entries/by-name/${NAME}`]);
    expect(found.url).toBe(DISCOVERY_URL);
    expect(found.document.publisher.party_id).toBe(PARTY);
    expect(found.cns).toMatchObject({ name: NAME, party: PARTY, url: DISCOVERY_URL });
  });

  it("adds /api/scan to a Scan root URL", async () => {
    const requested: string[] = [];
    const fetch = withScan({ status: 200, body: scanEntry() }, requested);
    await discoverByCns(NAME, "https://scan.example.net/", { fetch });
    expect(requested[0]).toBe(`${SCAN}/v0/ans-entries/by-name/${NAME}`);
  });

  it("refuses a discovery document of another party than the entry's owner", async () => {
    const fetch = withScan({ status: 200, body: scanEntry({ user: "someone-else::1220ffff" }) });
    await expect(discoverByCns(NAME, SCAN, { fetch })).rejects.toThrow(
      /owned by someone-else::1220ffff/,
    );
  });

  it("refuses a document that names another CNS name", async () => {
    const publisher = fakePublisher();
    (publisher.model.discovery.publisher as Record<string, unknown>).cns_name = "other.cns";
    const fetch = withScan({ status: 200, body: scanEntry() }, [], publisher);
    await expect(discoverByCns(NAME, SCAN, { fetch })).rejects.toThrow(/CNS name other\.cns/);
  });

  it("accepts a document that names the same CNS name", async () => {
    const publisher = fakePublisher();
    (publisher.model.discovery.publisher as Record<string, unknown>).cns_name = NAME;
    const fetch = withScan({ status: 200, body: scanEntry() }, [], publisher);
    const found = await discoverByCns(NAME, SCAN, { fetch });
    expect(found.document.publisher.cns_name).toBe(NAME);
  });
});

describe("followFeed with the CNS entry", () => {
  it("syncs while discovery stays bound to the entry", async () => {
    const fetch = withScan({ status: 200, body: scanEntry() });
    const found = await discoverByCns(NAME, SCAN, { fetch });
    const feed = followFeed(found.url, { fetch, cns: found.cns });
    expect((await feed.sync()).newlyEffective.length).toBeGreaterThan(0);
  });

  it("refuses a later discovery that names another publisher, before reading a page", async () => {
    const publisher = fakePublisher();
    const requested: string[] = [];
    const fetch: FetchLike = (url, init) => {
      requested.push(url);
      return withScan({ status: 200, body: scanEntry() }, [], publisher)(url, init);
    };
    const found = await discoverByCns(NAME, SCAN, { fetch });
    (publisher.model.discovery.publisher as Record<string, unknown>).party_id =
      "someone-else::1220ffff";
    const feed = followFeed(found.url, { fetch, cns: found.cns });
    requested.length = 0;
    await expect(feed.sync()).rejects.toThrow(
      new ConsumerError(
        `CNS ${NAME}: discovery names publisher someone-else::1220ffff, but ${NAME} is owned by ${PARTY}`,
        DISCOVERY_URL,
      ),
    );
    expect(requested).toEqual([DISCOVERY_URL]);
    expect(feed.toJSON().poll).toBeNull();
  });

  it("refuses a cns option without a name and party", () => {
    expect(() =>
      followFeed(DISCOVERY_URL, {
        cns: { name: NAME } as unknown as { name: string; party: string },
      }),
    ).toThrow(ConsumerError);
  });
});

describe("the Scan URL", () => {
  it("is refused over plain http to a non-loopback host, before any request", async () => {
    const requested: string[] = [];
    const fetch: FetchLike = async (url) => {
      requested.push(url);
      throw new Error("no request expected");
    };
    await expect(discoverByCns(NAME, "http://scan.example.net", { fetch })).rejects.toThrow(
      /not an https URL/,
    );
    await expect(lookupCnsEntry(NAME, "ftp://scan.example.net", { fetch })).rejects.toThrow(
      ConsumerError,
    );
    await expect(lookupCnsEntry(NAME, "not a url", { fetch })).rejects.toThrow(/not a URL/);
    expect(requested).toEqual([]);
  });

  it.each(["http://localhost:5012", "http://127.0.0.1:5012/api/scan", "http://[::1]:5012"])(
    "is accepted over plain http to loopback (%s)",
    async (scanUrl) => {
      const requested: string[] = [];
      const fetch: FetchLike = async (url) => {
        requested.push(url);
        return {
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify(scanEntry()),
        };
      };
      const entry = await lookupCnsEntry(NAME, scanUrl, { fetch });
      expect(entry.party).toBe(PARTY);
      expect(requested).toHaveLength(1);
    },
  );
});

describe("lookupCnsEntry", () => {
  const lookup = (answer: Answer, now?: Date) =>
    lookupCnsEntry(NAME, SCAN, { fetch: withScan(answer), ...(now ? { now } : {}) });

  it("ignores fields it does not use, numbers included", async () => {
    const entry = await lookup({ status: 200, body: scanEntry({ revision: 7 }) });
    expect(entry.name).toBe(NAME);
  });

  it("reads the entry", async () => {
    expect(await lookup({ status: 200, body: scanEntry() })).toEqual({
      name: NAME,
      party: PARTY,
      url: DISCOVERY_URL,
      description: "CADF feeds",
      expiresAt: "2099-01-01T00:00:00Z",
    });
  });

  it.each<[string, Answer, RegExp]>([
    ["an unknown name", { status: 404, body: { error: "not found" } }, /404/],
    ["an answer for another name", { status: 200, body: scanEntry({ name: "x.cns" }) }, /not/],
    ["an entry without a user", { status: 200, body: scanEntry({ user: 1 }) }, /lacks/],
    ["a body without an entry", { status: 200, body: {} }, /no entry/],
    ["a plain http url", { status: 200, body: scanEntry({ url: "http://feed.example" }) }, /https/],
    ["a url that is not a URL", { status: 200, body: scanEntry({ url: "nope" }) }, /not a URL/],
    [
      "an expired entry",
      { status: 200, body: scanEntry({ expires_at: "2020-01-01T00:00:00Z" }) },
      /expired/,
    ],
    ...[
      ["a timezone-less expires_at", "2099-01-01T00:00:00"],
      ["an expires_at that rolls over", "2099-02-30T00:00:00Z"],
      ["an expires_at with hour 24", "2099-01-01T24:00:00Z"],
    ].map(([label, at]): [string, Answer, RegExp] => [
      label as string,
      { status: 200, body: scanEntry({ expires_at: at }) },
      /not a timestamp/,
    ]),
  ])("refuses %s", async (_, answer, message) => {
    const failure = await lookup(answer).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ConsumerError);
    expect((failure as ConsumerError).message).toMatch(message);
  });

  it("reads an entry that never expires (Scan sends expires_at null)", async () => {
    const entry = await lookup({ status: 200, body: scanEntry({ expires_at: null }) });
    expect(entry.expiresAt).toBeUndefined();
  });

  it("reads an expires_at with microseconds or an offset", async () => {
    for (const at of ["2099-01-01T00:00:00.123456Z", "2099-01-01T01:00:00+01:00"]) {
      const entry = await lookup({ status: 200, body: scanEntry({ expires_at: at }) });
      expect(entry.expiresAt).toBe(at);
    }
  });

  it("refuses an offset time that is already past", async () => {
    const answer = { status: 200, body: scanEntry({ expires_at: "2030-01-01T01:00:00+01:00" }) };
    await expect(lookup(answer, new Date("2030-01-01T00:00:00Z"))).rejects.toThrow(/expired/);
  });

  it("reads expiry against the given time", async () => {
    const answer = { status: 200, body: scanEntry({ expires_at: "2030-01-01T00:00:00Z" }) };
    await expect(lookup(answer, new Date("2031-01-01T00:00:00Z"))).rejects.toThrow(/expired/);
  });
});
