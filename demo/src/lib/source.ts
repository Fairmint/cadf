/**
 * Which publisher the demo reads. A consumer stores a base URL (and the feed
 * id it follows) and nothing else: every other URL comes from the discovery
 * document under that base URL.
 */

export type SourceKind = "devnet" | "mainnet" | "custom";

export interface Preset {
  readonly kind: Exclude<SourceKind, "custom">;
  readonly label: string;
  /** Null while the network has no public feed. */
  readonly baseUrl: string | null;
  readonly note: string;
}

export const DEVNET_BASE_URL = "https://apiv2.dev.fairmint.co/cadf";

export const PRESETS: readonly Preset[] = [
  {
    kind: "devnet",
    label: "DevNet",
    baseUrl: DEVNET_BASE_URL,
    note: "Fairmint's public DevNet feed",
  },
  {
    kind: "mainnet",
    label: "MainNet",
    baseUrl: null,
    note: "Not live yet",
  },
];

/** The source the page reads: a preset, or any publisher's base URL. */
export interface Source {
  readonly kind: SourceKind;
  /** Empty for MainNet (not live) and for a custom source with no valid URL. */
  readonly baseUrl: string;
}

export const DEFAULT_SOURCE: Source = { kind: "devnet", baseUrl: DEVNET_BASE_URL };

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
 * The source a `?feed=` value selects: `devnet` (also the default),
 * `mainnet`, or a base URL. A URL that matches a preset selects the preset;
 * an invalid URL selects a custom source with no base URL, so nothing is
 * fetched until the reader fixes it.
 */
export function sourceFromParam(param: string | null): Source & { readonly draft: string } {
  const value = param?.trim() ?? "";
  if (value === "" || value === "devnet") return { ...DEFAULT_SOURCE, draft: "" };
  if (value === "mainnet") return { kind: "mainnet", baseUrl: "", draft: "" };
  const normalized = normalizeBaseUrl(value);
  if (normalized === DEVNET_BASE_URL) return { ...DEFAULT_SOURCE, draft: "" };
  return {
    kind: "custom",
    baseUrl: baseUrlProblem(normalized) === null ? normalized : "",
    draft: value,
  };
}

/** The `?feed=` value for a source; null for the default. */
export function sourceToParam(source: Source, draft: string): string | null {
  switch (source.kind) {
    case "devnet":
      return null;
    case "mainnet":
      return "mainnet";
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
  const feed = sourceToParam(source, draft);
  if (feed === null) params.delete("feed");
  else params.set("feed", feed);
  if (feedId === null) params.delete("feed_id");
  else params.set("feed_id", feedId);
  const search = params.toString();
  return search === "" ? "" : `?${search}`;
}
