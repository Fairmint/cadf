/**
 * Which publisher the demo reads. A consumer stores a base URL (and the feed
 * id it follows) and nothing else: every other URL comes from the discovery
 * document under that base URL.
 */
import { SAMPLE_BASE_URL } from "./sample";

export type SourceKind = "sample" | "example" | "custom";

/**
 * A live feed, one click away. It is one publisher among any: "Any URL" reads
 * any other. Its publisher may restart it, so it can be empty: the page then
 * says so, and never shows the sample in its place.
 */
export const EXAMPLE_FEED = {
  baseUrl: "https://apiv2.dev.fairmint.co/cadf",
} as const;

/** The source the page reads: the sample, the live example, or any publisher's base URL. */
export interface Source {
  readonly kind: SourceKind;
  /** Empty for a custom source with no valid URL. */
  readonly baseUrl: string;
}

/** What a first visit opens on: the sample feed, which needs no server and always has values. */
export const SAMPLE_SOURCE: Source = { kind: "sample", baseUrl: SAMPLE_BASE_URL };
export const EXAMPLE_SOURCE: Source = { kind: "example", baseUrl: EXAMPLE_FEED.baseUrl };

/** Trims and drops trailing slashes. */
export function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

/**
 * Why `value` cannot be a publisher base URL, or null when it can: an
 * absolute http(s) URL with no credentials, query or fragment.
 */
export function baseUrlProblem(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return "Enter a URL.";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return "Not an absolute URL. Enter one such as https://feed.example.com/cadf.";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    return "Only http and https URLs can be read.";
  if (url.username !== "" || url.password !== "") return "A feed URL carries no credentials.";
  if (url.search !== "" || url.hash !== "")
    return "Enter the base URL only, with no query or fragment.";
  return null;
}

/**
 * The source a `?feed=` value selects: the sample (none, or `sample`), the live
 * example (`example`, or `devnet`, which older links carry), or a base URL.
 * The example's URL selects the example; an invalid URL selects a custom
 * source with no base URL, so nothing is fetched until the reader fixes it.
 * A `feedId` with no `feed` is a link from when the example was the default,
 * so it still opens the example.
 */
export function sourceFromParam(
  param: string | null,
  feedId: string | null = null,
): Source & { readonly draft: string } {
  const value = param?.trim() ?? "";
  if (value === "sample" || (value === "" && feedId === null))
    return { ...SAMPLE_SOURCE, draft: "" };
  const normalized = normalizeBaseUrl(value);
  if (["", "example", "devnet", EXAMPLE_FEED.baseUrl].includes(normalized))
    return { ...EXAMPLE_SOURCE, draft: "" };
  return {
    kind: "custom",
    baseUrl: baseUrlProblem(normalized) === null ? normalized : "",
    draft: value,
  };
}

/** The `?feed=` value for a source; null for the default, the sample. */
export function sourceToParam(source: Source, draft: string): string | null {
  switch (source.kind) {
    case "sample":
      return null;
    case "example":
      return "example";
    case "custom": {
      const value = source.baseUrl || normalizeBaseUrl(draft);
      return value === "" ? null : value;
    }
  }
}

/** The page's query string for a source and an optional feed id, keeping unrelated parameters. */
export function searchFor(
  current: string,
  source: Source,
  draft: string,
  feedId: string | null,
): string {
  const params = new URLSearchParams(current);
  // With a feed id and no `feed`, `sourceFromParam` opens the example.
  const feed = sourceToParam(source, draft) ?? (feedId === null ? null : "sample");
  if (feed === null) params.delete("feed");
  else params.set("feed", feed);
  if (feedId === null) params.delete("feed_id");
  else params.set("feed_id", feedId);
  const search = params.toString();
  return search === "" ? "" : `?${search}`;
}
