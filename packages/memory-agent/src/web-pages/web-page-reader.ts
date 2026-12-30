import { Context, Effect, Layer, Schema } from "effect";
import { Duration } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

/** Longest response read into the converter; larger pages fail instead of being read. */
const maxResponseBytes = 5_000_000;

/** One page fetch stops after this long; the model sees a timeout failure, not a hang. */
const fetchTimeout = Duration.seconds(30);

const userAgent = "context-agent web-fetch";

const WebPageReadFailureReason = Schema.Literals([
  "invalid_url",
  "private_address",
  "unavailable",
  "timeout",
  "too_large",
  "http_error",
  "conversion_failed",
  "empty_content",
]);
type WebPageReadFailureReason = typeof WebPageReadFailureReason.Type;

const failureMessages: Record<WebPageReadFailureReason, string> = {
  invalid_url: "The URL is not a valid http(s) URL.",
  private_address:
    "The URL points at a loopback or private address; only public pages are fetched.",
  unavailable: "The page could not be reached.",
  timeout: "The page took too long to answer.",
  too_large: "The page is too large to read.",
  http_error: "The server answered with an error status, so there is no page to read.",
  conversion_failed: "The page could not be converted to Markdown.",
  empty_content: "The page has no readable content; it may need JavaScript or is blocking readers.",
};

/**
 * Why a `read_web_page` call produced no page. Nothing is retried for the caller: the model gets the
 * reason and decides whether to call again.
 */
export class WebPageReadFailed extends Schema.TaggedError<
  WebPageReadFailed,
  { readonly brand: unique symbol }
>()("WebPageReadFailed", {
  reason: WebPageReadFailureReason,
  status: Schema.NullOr(Schema.Int),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return `web_fetch_${this.reason}: ${failureMessages[this.reason]}`;
  }
}

const isPrivateAddress = (host: string) =>
  host === "0.0.0.0" ||
  host.startsWith("127.") ||
  host.startsWith("10.") ||
  host.startsWith("192.168.") ||
  host.startsWith("169.254.") ||
  /^172\.(1[6-9]|2\d|3[01])\./.test(host);

/**
 * Loopback, private and link-local hosts, by literal only: a public name resolving to a private
 * address is not caught (no DNS lookup happens here).
 */
const isPrivateHost = (given: string) => {
  const host = given.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  // Literal IPv6: loopback, unspecified, IPv4-mapped, unique-local and link-local.
  if (host.includes(":")) {
    if (host === "::1" || host === "::") return true;
    const mapped = /^::ffff:(.+)$/.exec(host);
    if (mapped !== null) return isPrivateAddress(mapped[1]);
    return /^(f[cd]|fe80)/.test(host);
  }
  return isPrivateAddress(host);
};

const pageUrl = (given: string) =>
  Effect.gen(function* () {
    const url = yield* Effect.try({
      try: () => new URL(given),
      catch: () => WebPageReadFailed.make({ reason: "invalid_url", status: null }),
    });
    if (url.protocol !== "http:" && url.protocol !== "https:")
      return yield* WebPageReadFailed.make({ reason: "invalid_url", status: null });
    if (isPrivateHost(url.hostname))
      return yield* WebPageReadFailed.make({ reason: "private_address", status: null });
    return url.href;
  });

const make = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;

  /** One GET. Redirects are followed; the response is read inside this effect's scope. */
  const fetchPage = (given: string) =>
    Effect.gen(function* () {
      const url = yield* pageUrl(given);
      const response = yield* client
        .execute(
          HttpClientRequest.get(url).pipe(
            HttpClientRequest.setHeaders({
              "user-agent": userAgent,
              accept: "text/html, application/xhtml+xml, */*;q=0.8",
            }),
          ),
        )
        .pipe(
          Effect.mapError(() => WebPageReadFailed.make({ reason: "unavailable", status: null })),
        );
      if (response.status < 200 || response.status >= 300)
        return yield* WebPageReadFailed.make({ reason: "http_error", status: response.status });
      const contentLength = Number(response.headers["content-length"]);
      if (Number.isFinite(contentLength) && contentLength > maxResponseBytes)
        return yield* WebPageReadFailed.make({ reason: "too_large", status: response.status });
      const html = yield* response.text.pipe(
        Effect.mapError(() =>
          WebPageReadFailed.make({ reason: "unavailable", status: response.status }),
        ),
      );
      if (html.length > maxResponseBytes)
        return yield* WebPageReadFailed.make({ reason: "too_large", status: response.status });
      return { url, html };
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: fetchTimeout,
        orElse: () => Effect.fail(WebPageReadFailed.make({ reason: "timeout", status: null })),
      }),
    );

  return { fetchPage };
});

/** Fetches public http(s) pages over GET for the `read_web_page` tool. */
export class WebPageReader extends Context.Service<WebPageReader, Effect.Success<typeof make>>()(
  "memory-agent/web-pages/web-page-reader/WebPageReader",
) {
  static readonly layer = Layer.effect(WebPageReader, make).pipe(
    Layer.provide(FetchHttpClient.layer),
  );
}
