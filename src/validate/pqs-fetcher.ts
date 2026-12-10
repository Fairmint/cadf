import { DECLARATION_PACKAGE_NAME, DECLARATION_TEMPLATE } from "../internal/protocol.js";
import { isRecord } from "../internal/util.js";
import {
  type DeclarationFetcher,
  LedgerError,
  type ListedDeclaration,
  parseDeclarationArgument,
} from "./ledger.js";

/**
 * Runs one SQL statement with positional parameters (`$1`, `$2`, ...) against
 * a Participant Query Store database and returns its rows. A `pg` client's
 * `(sql, params) => client.query(sql, params).then((r) => r.rows)` fits; the
 * package depends on no Postgres driver.
 */
export type PqsQuery = (
  sql: string,
  params: readonly unknown[],
) => Promise<readonly Record<string, unknown>[]>;

export interface PqsDeclarationFetcherOptions {
  query: PqsQuery;
}

/** PQS names a template by package name, module and entity. */
const PQS_TEMPLATE = `${DECLARATION_PACKAGE_NAME}:${DECLARATION_TEMPLATE}`;

// `lookup_contract` and `active` are the PQS SQL API, the interface PQS promises; the
// tables behind them are not. A PQS database holds the contracts of the parties its
// participant hosts and PQS follows, so there is no `readAs` here.
const LOOKUP_SQL = `select template_fqn, creation_package_id, archived_at_offset, payload
from lookup_contract($1)
where payload_type = 'template'`;

const ACTIVE_SQL = `select contract_id, creation_package_id, payload
from active($1)
where payload->>'feedId' = $2 and payload->>'publisher' = $3`;

function text(row: Record<string, unknown>, column: string): string {
  const v = row[column];
  if (typeof v !== "string" || v === "")
    throw new LedgerError(`PQS row has no ${column} (is it a PQS database?)`);
  return v;
}

/** jsonb arrives parsed from most drivers and as text from some. */
function payloadOf(row: Record<string, unknown>): unknown {
  const p = row.payload;
  if (typeof p !== "string") return p;
  try {
    return JSON.parse(p);
  } catch {
    throw new LedgerError("PQS row payload is not JSON");
  }
}

/**
 * A `DeclarationFetcher` that reads declarations from a PQS (Participant
 * Query Store) database instead of the Ledger JSON API: `lookup_contract`
 * for one contract, `active` for the fork check. PQS keeps archived
 * contracts until pruned, as the JSON API does.
 *
 * PQS records a transaction's ledger effective time, not its record time, so
 * the create's update id and record time are not compared (the lookup says so
 * in `warnings`), as in a disclosure check.
 */
export function pqsDeclarationFetcher(opts: PqsDeclarationFetcherOptions): DeclarationFetcher {
  return {
    readsArchived: true,

    async listActiveDeclarations(context) {
      const rows = await opts.query(ACTIVE_SQL, [
        PQS_TEMPLATE,
        context.feed_id,
        context.publisher_party,
      ]);
      return rows.map(
        (row): ListedDeclaration => ({
          contract_id: text(row, "contract_id"),
          template_id: `${text(row, "creation_package_id")}:${DECLARATION_TEMPLATE}`,
          declaration: parseDeclarationArgument(payloadOf(row)),
        }),
      );
    },

    async fetchDeclaration(contractId) {
      const row = (await opts.query(LOOKUP_SQL, [contractId]))[0];
      if (!row || !isRecord(row)) return { status: "not_found" };
      // A contract of another template is not a declaration, whatever its id. The name must
      // match whole: a suffix test would take `other-pkg:XCadf.Declaration:CadfDeclaration`.
      if (text(row, "template_fqn") !== PQS_TEMPLATE) return { status: "not_found" };
      const archived = row.archived_at_offset !== null && row.archived_at_offset !== undefined;
      return {
        status: archived ? "archived" : "active",
        template_id: `${text(row, "creation_package_id")}:${DECLARATION_TEMPLATE}`,
        declaration: parseDeclarationArgument(payloadOf(row)),
        warnings: [
          "its create's update id and record time were not compared: PQS records the ledger effective time, not the record time",
        ],
      };
    },
  };
}
