import { beforeAll, describe, expect, it } from "vitest";
import type { ArchiveSnapshot } from "../src/core/types.js";
import {
  type ActiveDeclaration,
  declarationMatchErrors,
  type LedgerDeclaration,
} from "../src/validate/index.js";
import {
  buildModel,
  type FeedModel,
  must,
  PACKAGE_ID,
  TEMPLATE_ID,
} from "./fixtures/feed-server.js";

let model: FeedModel;
let snapshot: ArchiveSnapshot;
let found: ActiveDeclaration;

beforeAll(async () => {
  model = await buildModel("https://feed.example");
  // Revision 2 of 2027-01-03T00:00:00Z: it supersedes revision 1. The head advanced past it, so the
  // ledger holds it archived, with its create arguments (route A).
  snapshot = must(model.snapshots[2]);
  const entry = must(model.ledger.get(snapshot.declaration.contract_id));
  if (entry.status !== "archived" || !entry.declaration) throw new Error("fixture");
  found = {
    status: "active",
    template_id: entry.template_id,
    signatories: [entry.declaration.publisher],
    declaration: entry.declaration,
  };
});

const errorsWith = (declaration: Partial<LedgerDeclaration>, templateId?: string | null) =>
  declarationMatchErrors(
    {
      template_id: templateId === undefined ? found.template_id : templateId,
      signatories: found.signatories,
      declaration: { ...found.declaration, ...declaration },
    },
    snapshot,
    model.discovery,
  );

describe("declarationMatchErrors", () => {
  it("accepts the declaration the snapshot was anchored with", () => {
    expect(errorsWith({})).toEqual([]);
    // The ledger may write the same instant with more fractional digits.
    expect(errorsWith({ asOf: snapshot.as_of.replace("Z", ".000000Z") })).toEqual([]);
    expect(errorsWith({ asOf: "2027-01-03T01:00:00.000000+01:00" })).toEqual([]);
  });

  it("needs the version of the snapshot's methodology, when that is known", () => {
    const against = (spec_version: string) =>
      declarationMatchErrors(found, snapshot, model.discovery, { spec_version });
    expect(against(found.declaration.specVersion)).toEqual([]);
    expect(against("0.6")).toEqual([
      `specVersion ${found.declaration.specVersion} is not 0.6, that of the snapshot's methodology`,
    ]);
  });

  it.each<[string, Partial<LedgerDeclaration>, RegExp]>([
    ["publisher", { publisher: "someone-else::1220" }, /publisher is not the discovery/],
    ["feed", { feedId: "other-feed" }, /feedId other-feed differs/],
    ["as_of", { asOf: "2027-01-02T00:00:00.000001Z" }, /asOf .* is not/],
    ["as_of (offset)", { asOf: "2027-01-03T01:00:00.000001+01:00" }, /asOf .* is not/],
    ["root", { merkleRoot: "0".repeat(64) }, /wrong root: ledger has 0{64}/],
    ["methodology hash", { methodologyHash: "1".repeat(64) }, /methodologyHash differs/],
    ["signing key", { signingKeyId: "other-key" }, /signingKeyId other-key is not/],
    ["specification version", { specVersion: "0.3" }, /specVersion 0.3; this validator reads 0.5/],
    ["mode", { mode: "Full" }, /mode Full is not root/],
    ["revision", { revision: "3" }, /revision 3 is not 2/],
    ["missing revision", { revision: null }, /has no revision; every declaration carries one/],
    ["missing history", { history: null }, /has no history; every declaration carries one/],
    ["supersedes", { supersedes: null }, /supersedes nothing is not/],
    ["root-mode items", { items: ["x"] }, /a root-mode declaration carries items/],
  ])("reports another %s", (_, change, message) => {
    expect(errorsWith(change)).toContainEqual(expect.stringMatching(message));
  });

  it("needs the publisher to be the only party that signed the contract", () => {
    const { publisher } = found.declaration;
    const signedBy = (signatories: readonly string[] | null | undefined) => {
      const { signatories: _, ...rest } = found;
      return declarationMatchErrors(
        signatories === undefined ? rest : { ...rest, signatories },
        snapshot,
        model.discovery,
      );
    };
    expect(signedBy([publisher])).toEqual([]);
    // A released package's own check returned it.
    expect(signedBy(null)).toEqual([]);
    for (const others of [["someone-else::1220"], [publisher, "someone-else::1220"], []])
      expect(signedBy(others)).toEqual([expect.stringMatching(/^it is signed by .*, not by/)]);
    expect(signedBy(undefined)).toEqual(["the ledger lookup does not say who signed it"]);
  });

  it("does not take a package for released because discovery pins it", () => {
    const pinned = "9".repeat(64);
    const discovery = {
      ...model.discovery,
      declaration_template: { ...model.discovery.declaration_template, package_id: pinned },
    };
    expect(
      declarationMatchErrors(
        { ...found, template_id: `${pinned}:Cadf.Declaration:CadfDeclaration` },
        snapshot,
        discovery,
      ),
    ).toEqual([expect.stringMatching(/package id 9{64} is not a released/)]);
  });

  it("reports a template or package discovery does not name", () => {
    expect(errorsWith({}, `${PACKAGE_ID}:Other:Template`)).toContainEqual(
      expect.stringMatching(/template .* is not Cadf.Declaration:CadfDeclaration/),
    );
    expect(errorsWith({}, `${"0".repeat(64)}:Cadf.Declaration:CadfDeclaration`)).toContainEqual(
      expect.stringMatching(/package id 0{64} is not/),
    );
  });

  it("reports an unconfirmed package when the lookup names no template", () => {
    expect(errorsWith({}, null)).toEqual([
      expect.stringMatching(/the declaration's package is not confirmed/),
    ]);
  });

  it("reports a served template_id the ledger contradicts", () => {
    const served = {
      ...snapshot,
      declaration: { ...snapshot.declaration, template_id: TEMPLATE_ID },
    };
    const other = `${"f".repeat(64)}:Cadf.Declaration:CadfDeclaration`;
    const discovery = {
      ...model.discovery,
      declaration_template: { ...model.discovery.declaration_template, package_id: null },
    };
    expect(
      declarationMatchErrors({ ...found, template_id: other }, served, discovery),
    ).toContainEqual(expect.stringMatching(/template_id .* is not the ledger's/));
  });

  it("compares the create's update id and record time when the fetcher read them", () => {
    const d = snapshot.declaration;
    const match = (created: { update_id: string; record_time: string }) =>
      declarationMatchErrors({ ...found, created }, snapshot, model.discovery);
    expect(
      match({ update_id: d.update_id, record_time: d.record_time.replace("Z", ".000Z") }),
    ).toEqual([]);
    expect(match({ update_id: "1220other", record_time: d.record_time })).toEqual([
      expect.stringMatching(/update id 1220other is not the served/),
    ]);
    expect(match({ update_id: d.update_id, record_time: "2020-01-01T00:00:00Z" })).toEqual([
      expect.stringMatching(/record time 2020-01-01T00:00:00Z is not the served/),
    ]);
  });
});
