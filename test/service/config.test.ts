import { describe, expect, it } from "vitest";
import { serviceConfigFromEnv } from "../../src/service/config.js";

const base = {
  CADF_METHODOLOGY: "m.json",
  CADF_SOURCES: "s.mjs",
  CADF_BASE_URL: "https://feed.example.com/",
  CADF_FEED_START: "2027-01-02T00:00:00Z",
};

describe("serviceConfigFromEnv", () => {
  it("reads the profiles, the retired keys, the source timeout and the error detail", () => {
    expect(serviceConfigFromEnv(base)).toMatchObject({
      profileFiles: [],
      retiredKeysFile: null,
      sourceTimeoutSeconds: 300,
      logErrorDetail: false,
    });
    expect(
      serviceConfigFromEnv({
        ...base,
        CADF_PROFILES: "a.json, b.json",
        CADF_RETIRED_KEYS: "keys.json",
        CADF_SOURCE_TIMEOUT_SECONDS: "0",
        CADF_LOG_ERROR_DETAIL: "1",
      }),
    ).toMatchObject({
      profileFiles: ["a.json", "b.json"],
      retiredKeysFile: "keys.json",
      sourceTimeoutSeconds: 0,
      logErrorDetail: true,
    });
    for (const bad of ["-1", "x", "99999999"])
      expect(() => serviceConfigFromEnv({ ...base, CADF_SOURCE_TIMEOUT_SECONDS: bad })).toThrow(
        "CADF_SOURCE_TIMEOUT_SECONDS must be a number of seconds from 0 (no limit) to",
      );
  });

  it("takes the party's own key with its synchronizer, and never the key of the items", () => {
    const seed = "ab".repeat(32);
    const live = {
      ...base,
      CADF_LEDGER_JSON_API_URL: "https://host.example.com",
      CADF_PUBLISHER_PARTY: "example-publisher::1220",
      CADF_SIGNING_SEED: "cd".repeat(32),
      CADF_LEDGER_PARTY_SEED: seed,
      CADF_LEDGER_SYNCHRONIZER_ID: "example-synchronizer::1220",
    };
    expect(serviceConfigFromEnv(live)).toMatchObject({ demo: false });
    const refused = (changes: Record<string, string>) =>
      expect(() => serviceConfigFromEnv({ ...live, ...changes }));
    refused({ CADF_LEDGER_SYNCHRONIZER_ID: "" }).toThrow("needs CADF_LEDGER_SYNCHRONIZER_ID");
    refused({ CADF_LEDGER_PARTY_SEED: "ab" }).toThrow("CADF_LEDGER_PARTY_SEED must be 64 hex");
    refused({ CADF_SIGNING_SEED: seed.toUpperCase() }).toThrow("must be another key than");
  });

  it("refuses a feed start that is no calendar date, with the other problems", () => {
    for (const day of ["2026-02-30", "2027-02-29", "2027-1-1"])
      expect(() => serviceConfigFromEnv({ ...base, CADF_FEED_START: day, CADF_PORT: "x" })).toThrow(
        /CADF_FEED_START must be YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ\n- CADF_PORT must be a port number/,
      );
    for (const start of ["2028-02-29", "2028-02-29T00:00:00Z"])
      expect(serviceConfigFromEnv({ ...base, CADF_FEED_START: start }).schedule).toEqual({
        every: "P1D",
        from: "2028-02-29T00:00:00Z",
      });
  });

  it("takes any interval, and sweeps at least once in each", () => {
    const read = (extra: Record<string, string>) => serviceConfigFromEnv({ ...base, ...extra });
    expect(read({ CADF_EVERY: "PT15M" })).toMatchObject({
      schedule: { every: "PT15M" },
      sweepMinutes: 15,
    });
    expect(read({ CADF_EVERY: "P1M" })).toMatchObject({
      schedule: { every: "P1M" },
      sweepMinutes: 60,
    });
    expect(() => read({ CADF_EVERY: "daily" })).toThrow("CADF_EVERY must be");
  });

  it("reads what discovery says of the feed", () => {
    expect(
      serviceConfigFromEnv({
        ...base,
        CADF_UPDATE_POLICY: "On every change.",
        CADF_MAX_INTERVAL: "P7D",
        CADF_ACCESS: "restricted",
        CADF_REPLACES: `{"feed_id":"tea-1","log_size":"9","log_root":"${"a".repeat(64)}"}`,
      }),
    ).toMatchObject({
      replaces: { feed_id: "tea-1", log_size: "9", log_root: "a".repeat(64) },
      updatePolicy: "On every change.",
      maxInterval: "P7D",
      access: "restricted",
    });
    expect(() =>
      serviceConfigFromEnv({ ...base, CADF_MAX_INTERVAL: "weekly", CADF_ACCESS: "secret" }),
    ).toThrow(
      /CADF_ACCESS must be[\s\S]*CADF_MAX_INTERVAL must be|CADF_MAX_INTERVAL must be[\s\S]*CADF_ACCESS must be/,
    );
  });

  it("refuses a feed to replace that discovery could not name", () => {
    for (const text of ["tea-1", "{}", '{"feed_id":"tea-1","log_size":"9"}'])
      expect(() => serviceConfigFromEnv({ ...base, CADF_REPLACES: text })).toThrow(
        "CADF_REPLACES must be",
      );
  });

  it("does not ask for the variables of parts the host gives", () => {
    const { CADF_SOURCES: _, ...env } = { ...base, CADF_PUBLISHER_PARTY: "p::1220ab" };
    const config = serviceConfigFromEnv(env, { sources: {}, ledger: {}, signer: {} });
    expect(config).toMatchObject({ demo: false, signingSeed: null });
    expect(() => serviceConfigFromEnv(env, { ledger: {} })).toThrow(
      /CADF_SOURCES is required[\s\S]*CADF_SIGNING_SEED is required/,
    );
  });
});
