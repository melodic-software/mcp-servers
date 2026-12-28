export const RATE_LIMIT_HEADER = Object.freeze({
  remaining: "x-ratelimit-remaining",
  reset: "x-ratelimit-reset",
});

export interface HttpResponse {
  readonly status: number;
  readonly headers: ReadonlyMap<string, string>;
  readonly body: string;
}

export function parseIncludedResponse(stdout: string): HttpResponse | undefined {
  const statusLine = /^HTTP\/\S+ (\d{3})/.exec(stdout);
  if (statusLine === null) return undefined;
  const split = /\r?\n\r?\n/.exec(stdout);
  const head = split === null ? stdout : stdout.slice(0, split.index);
  const headers = new Map<string, string>();
  for (const line of head.split(/\r?\n/).slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  return {
    status: Number(statusLine[1]),
    headers,
    body: split === null ? "" : stdout.slice(split.index + split[0].length),
  };
}

export function headerNumber(response: HttpResponse, name: string): number | undefined {
  const raw = response.headers.get(name);
  return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : undefined;
}
