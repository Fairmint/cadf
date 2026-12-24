/** Reading the options the commands share, with errors that name the option. */
import { readFileSync } from "node:fs";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import {
  declarationFetcherFromEnv,
  disclosureFetcherFromEnv,
  type Env,
  FEED_TOKEN_ENV,
} from "../cli-env.js";
import { DATE_RE } from "../core/types.js";
import { withMissingScheme } from "../internal/request.js";
import { errorText } from "../internal/util.js";
import { isInstant } from "../rules/schedule.js";
import type { ExpectedPublisher } from "../validate/expect.js";
import type { DeclarationFetcher } from "../validate/ledger.js";
import { type ProfileDefinition, parseProfile } from "../validate/profiles.js";
import { UsageError } from "./command.js";

/** Where the documentation is for someone who has only the installed package. */
export const DOCS_URL = "https://github.com/Fairmint/cadf/blob/main/docs";

/** `parseArgs`, strict, with every failure a `UsageError`. An empty value is one: an unset variable. */
export function parseOptions<T extends ParseArgsOptionsConfig>(
  argv: readonly string[],
  options: T,
) {
  let parsed: ReturnType<
    typeof parseArgs<{ args: string[]; allowPositionals: true; strict: true; options: T }>
  >;
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, strict: true, options });
  } catch (e) {
    // Node.js goes on about positional arguments; the first sentence names the option.
    throw new UsageError(errorText(e).split(/\n|\. To specify/)[0] ?? "");
  }
  for (const [name, value] of Object.entries(parsed.values))
    for (const one of Array.isArray(value) ? value : [value])
      if (typeof one === "string" && one.trim() === "")
        throw new UsageError(`--${name} needs a value`);
  return parsed;
}

/** An http(s) URL, or a `UsageError` that suggests one when only the scheme is missing. */
function httpUrl(text: string, what: string): string {
  const url = text.trim();
  if (/^https?:\/\/[^/\s]/i.test(url) && URL.canParse(url)) return url;
  if (withMissingScheme(url) !== null) {
    const scheme = /^(localhost|127\.|0\.0\.0\.0)/i.test(url) ? "http" : "https";
    throw new UsageError(`${what} ${url} has no scheme: did you mean ${scheme}://${url}?`);
  }
  throw new UsageError(`${what} "${url}" is not an http(s) URL, such as https://feed.example.com`);
}

export type FeedSource =
  | { readonly baseUrl: string }
  | { readonly cns: { readonly name: string; readonly scanUrl: string } };

/** The one feed host a command reads: `<base-url>`, or `--cns` with `--scan-url`. */
export function feedSourceOf(
  command: string,
  positionals: readonly string[],
  values: { readonly cns?: string | undefined; readonly "scan-url"?: string | undefined },
): FeedSource {
  const { cns: name, "scan-url": scanUrl } = values;
  if ((name === undefined) !== (scanUrl === undefined))
    throw new UsageError("--cns <name> and --scan-url <url> go together, in place of <base-url>");
  const [baseUrl, ...rest] = positionals;
  if (name !== undefined && scanUrl !== undefined) {
    if (baseUrl !== undefined)
      throw new UsageError("give either <base-url> or --cns with --scan-url, not both");
    return { cns: { name, scanUrl: httpUrl(scanUrl, "--scan-url") } };
  }
  if (baseUrl === undefined || baseUrl === "")
    throw new UsageError(`cadf ${command} needs the feed's base URL, or --cns with --scan-url`);
  if (rest.length > 0)
    throw new UsageError(`cadf ${command} takes one base URL, and got also: ${rest.join(" ")}`);
  return { baseUrl: httpUrl(baseUrl, "the base URL") };
}

type FeedFetch = (
  url: string,
  init: Omit<RequestInit, "headers"> & { headers: Record<string, string> },
) => Promise<Response>;

/** The `fetch` that shows the token of a restricted feed to its own host, and to no other. */
export function feedFetchOf(source: FeedSource, env: Env): { fetch?: FeedFetch } {
  const token = env[FEED_TOKEN_ENV]?.trim();
  if (!token) return {};
  if (!("baseUrl" in source))
    throw new UsageError(
      `${FEED_TOKEN_ENV} needs <base-url>: a CNS entry could name any host, and the token would go to it`,
    );
  // Named, not quoted: the platform's own error would show the token.
  if (!/^[\x21-\x7e]+$/.test(token))
    throw new UsageError(`${FEED_TOKEN_ENV} is not a bearer token`);
  const { origin } = new URL(source.baseUrl);
  return {
    fetch: (url, init) =>
      fetch(
        url,
        new URL(url).origin === origin
          ? { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } }
          : init,
      ),
  };
}

/** A whole-second UTC instant; a date alone is its midnight. */
export function instantOf(option: string, value: string): string {
  const instant = DATE_RE.test(value) ? `${value}T00:00:00Z` : value;
  if (!isInstant(instant))
    throw new UsageError(`${option} ${value} is not YYYY-MM-DDTHH:MM:SSZ, nor a date`);
  return instant;
}

/** A whole number, 1 or more. */
export function countOf(option: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1)
    throw new UsageError(`${option} must be a positive integer, not ${value}`);
  return n;
}

/** The longest delay a timer takes: about 24 days. */
const MAX_TIMEOUT_SECONDS = 2_147_483;

/** The signal that ends a run after `--timeout` seconds. */
export function timeoutOf(value: string | undefined): AbortSignal | undefined {
  if (value === undefined) return undefined;
  const seconds = Number(value);
  if (!(seconds > 0 && seconds <= MAX_TIMEOUT_SECONDS))
    throw new UsageError(
      `--timeout must be a number of seconds above 0 (at most ${MAX_TIMEOUT_SECONDS}), not ${value}`,
    );
  return AbortSignal.timeout(Math.ceil(seconds * 1000));
}

/** The publisher `--party` and `--network` name, or undefined when neither was given. */
export function expectedOf(values: {
  readonly party?: string | undefined;
  readonly network?: string | undefined;
}): ExpectedPublisher | undefined {
  const { party, network } = values;
  if (party === undefined && network === undefined) return undefined;
  return {
    ...(party !== undefined ? { partyId: party } : {}),
    ...(network !== undefined ? { network } : {}),
  };
}

/** The text of a file an option names. */
export function readOptionFile(option: string, file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    throw new UsageError(`${option} ${file} could not be read: ${errorText(e)}`);
  }
}

export function profilesOf(files: readonly string[] | undefined): ProfileDefinition[] | undefined {
  return files?.map((file) => {
    const text = readOptionFile("--profile", file);
    try {
      return parseProfile(text);
    } catch (e) {
      throw new UsageError(`--profile ${file}: ${errorText(e)}`);
    }
  });
}

/** The on-ledger check `--ledger`, with or without `--disclosure`, asks for. */
export function ledgerOf(
  values: { readonly ledger?: boolean | undefined; readonly disclosure?: boolean | undefined },
  env: Env,
): DeclarationFetcher | undefined {
  if (values.disclosure && !values.ledger) throw new UsageError("--disclosure needs --ledger");
  if (!values.ledger) return undefined;
  try {
    return values.disclosure ? disclosureFetcherFromEnv(env) : declarationFetcherFromEnv(env);
  } catch (e) {
    throw new UsageError(errorText(e));
  }
}
