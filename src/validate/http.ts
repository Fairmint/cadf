/**
 * The HTTP surface `cadf validate` needs: GET with request headers, the
 * status, response headers and the body as text. Tests pass their own client;
 * the default uses the platform `fetch`.
 */

export interface HttpResponse {
  status: number;
  /** A response header by case-insensitive name, or null. */
  header(name: string): string | null;
  body: string;
}

export interface HttpClient {
  get(url: string, headers?: Readonly<Record<string, string>>): Promise<HttpResponse>;
}

export interface FetchHttpClientOptions {
  /** Per-request timeout. Default 30 seconds. */
  timeoutMs?: number;
  /** Sent as `User-Agent`. Default `cadf-validate`; a generic client name, never a person's details. */
  userAgent?: string;
}

/** An `HttpClient` over the platform `fetch` (Node 18+, Bun, browsers). */
export function fetchHttpClient(options: FetchHttpClientOptions = {}): HttpClient {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const userAgent = options.userAgent ?? "cadf-validate";
  return {
    async get(url, headers = {}) {
      const res = await fetch(url, {
        method: "GET",
        headers: { accept: "application/json", "user-agent": userAgent, ...headers },
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await res.text();
      return { status: res.status, header: (name) => res.headers.get(name), body };
    },
  };
}
