import { afterEach, describe, expect, it, vi } from "vitest";
import xLastPageFixture from "./fixtures/x-last-page.json";
import xPageFixture from "./fixtures/x-page.json";
import {
  XApiError,
  XAuthError,
  XPageSchema,
  XRateLimitError,
  fetchXPage,
  normalizeXPage,
  renderXPost,
  signXRequest,
  type XCredentials,
} from "../src/x";

const TEST_CREDS: XCredentials = {
  consumerKey: "xvz1evFS4wEEPTGEFPHBog",
  consumerSecret: "kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3W9YkElV3QmU",
  accessToken: "370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb",
  accessTokenSecret: "LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE",
};

describe("X bookmark normalization and rendering", () => {
  it("normalizes long posts, quotes, link metadata, and missing expansions", () => {
    const page = XPageSchema.parse(xPageFixture);
    const posts = normalizeXPage(page);
    expect(posts).toHaveLength(3);

    const [longPost, quotedPost, missingExpansions] = posts;

    expect(longPost?.id).toBe("1001");
    expect(longPost?.url).toBe("https://x.com/i/status/1001");
    expect(longPost?.author).toBe("@alice_dev");
    expect(longPost?.publishedAt).toBe("2026-10-10T12:00:00.000Z");
    expect(longPost?.text).toBe(
      "Complete long-post body from the fixture explaining distributed consensus and durable workflows in detail.",
    );
    expect(longPost?.text).not.toContain("Truncated preview");
    expect(longPost?.title).toBe(
      "@alice_dev: Complete long-post body from the fixture explaining distributed consensus and du",
    );
    expect(longPost?.links).toEqual([
      {
        url: "https://example.com/articles/durable-workflows?ref=canonical",
        title: "Durable Workflows in Practice",
        description: "A field guide to idempotent step execution and state recovery.",
      },
    ]);

    const renderedLong = renderXPost(longPost!);
    expect(renderedLong).toContain("Complete long-post body from the fixture");
    expect(renderedLong).not.toContain("Truncated preview");
    expect(renderedLong).toContain("Durable Workflows in Practice");
    expect(renderedLong).toContain("A field guide to idempotent step execution and state recovery.");
    expect(renderedLong).toContain("https://example.com/articles/durable-workflows?ref=canonical");
    expect(renderedLong).toContain("https://x.com/i/status/1001");
    expect(renderedLong).toContain("@alice_dev");
    expect(renderedLong).toContain("2026-10-10T12:00:00.000Z");

    expect(quotedPost?.url).toBe("https://x.com/i/status/1002");
    expect(quotedPost?.links).toEqual([]);
    expect(quotedPost?.quote).toEqual({
      url: "https://x.com/i/status/9001",
      text: "Quoted insight about SQLite FTS5 ranking.",
      author: "@carol_q",
    });
    const renderedQuoted = renderXPost(quotedPost!);
    expect(renderedQuoted).toContain("Quoted insight about SQLite FTS5 ranking.");
    expect(renderedQuoted).toContain("@carol_q");
    expect(renderedQuoted).toContain("https://x.com/i/status/9001");

    expect(missingExpansions?.id).toBe("1003");
    expect(missingExpansions?.author).toBeNull();
    expect(missingExpansions?.quote).toBeNull();
    expect(missingExpansions?.title).toBe(
      "Post with missing author expansion and missing quoted reference.",
    );
  });

  it("supports documented note_post long-text shape and pages without next_token", () => {
    const page = XPageSchema.parse(xLastPageFixture);
    expect(page.meta?.next_token).toBeUndefined();
    const [post] = normalizeXPage(page);
    expect(post?.text).toBe("Full body delivered via documented note_post schema field.");
    expect(post?.text).not.toContain("Truncated note_post preview");
    expect(post?.links).toEqual([
      {
        url: "https://example.org/spec",
        title: "API Spec Notes",
        description: null,
      },
    ]);
  });

  it("handles empty pages with omitted data array", () => {
    const page = XPageSchema.parse({ meta: { result_count: 0 } });
    expect(normalizeXPage(page)).toEqual([]);
  });
});

describe("OAuth 1.0a signing", () => {
  // Official IETF RFC 5849 §1.2 HMAC-SHA1 test vector:
  // https://datatracker.ietf.org/doc/html/rfc5849#section-1.2
  it("matches the RFC 5849 section 1.2 HMAC-SHA1 test vector with query parameter sorting", () => {
    const url = new URL("http://photos.example.net/photos?size=original&file=vacation.jpg");
    const header = signXRequest({
      url,
      credentials: {
        consumerKey: "dpf43f3p2l4k3l03",
        consumerSecret: "kd94hf93k423kf44",
        accessToken: "nnch734d00sl2jdk",
        accessTokenSecret: "pfkkdhi9sl3r4s00",
      },
      nonce: "kllo9940pd9333jh",
      timestamp: "1191242096",
    });

    // RFC 5849 §1.2 signature: tR3+Ty81lMeYAr/Fid0kMTYa/WM=
    expect(header).toContain('oauth_signature="tR3%2BTy81lMeYAr%2FFid0kMTYa%2FWM%3D"');
    expect(header).toContain('oauth_consumer_key="dpf43f3p2l4k3l03"');
    expect(header).toContain('oauth_token="nnch734d00sl2jdk"');
    expect(header).toContain('oauth_signature_method="HMAC-SHA1"');
    expect(header).toContain('oauth_version="1.0"');
  });

  // Independent check for RFC 3986 percent-encoding of !'()* and spaces in query params.
  it("percent-encodes RFC 3986 reserved characters consistently regardless of query order", () => {
    const a = signXRequest({
      url: new URL("https://api.x.com/2/users/1/bookmarks?b=hello%20world!&a=x(y)*z'"),
      credentials: TEST_CREDS,
      nonce: "fixednonce",
      timestamp: "1700000000",
    });
    const b = signXRequest({
      url: new URL("https://api.x.com/2/users/1/bookmarks?a=x(y)*z'&b=hello%20world!"),
      credentials: TEST_CREDS,
      nonce: "fixednonce",
      timestamp: "1700000000",
    });
    expect(a).toBe(b);
  });
});

describe("fetchXPage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("signs the complete pagination query, respects maxResults, and parses the response", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify(xPageFixture), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const page = await fetchXPage({
      credentials: TEST_CREDS,
      userId: "370773112",
      cursor: "tok_abc+123",
      maxResults: 15,
    });

    expect(page.data).toHaveLength(3);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [requestUrl, init] = fetchSpy.mock.calls[0]!;
    const parsedUrl = new URL(String(requestUrl));
    expect(parsedUrl.origin + parsedUrl.pathname).toBe("https://api.x.com/2/users/370773112/bookmarks");
    expect(parsedUrl.searchParams.get("max_results")).toBe("15");
    expect(parsedUrl.searchParams.get("pagination_token")).toBe("tok_abc+123");
    expect(parsedUrl.searchParams.get("expansions")).toContain("author_id");
    expect(parsedUrl.searchParams.get("tweet.fields")).toContain("note_tweet");

    const authHeader = new Headers(init?.headers).get("authorization") ?? "";
    expect(authHeader.startsWith("OAuth ")).toBe(true);
    const nonce = authHeader.match(/oauth_nonce="([^"]+)"/)?.[1];
    const timestamp = authHeader.match(/oauth_timestamp="([^"]+)"/)?.[1];
    expect(nonce).toBeTruthy();
    expect(timestamp).toBeTruthy();
    expect(authHeader).toBe(
      signXRequest({
        url: parsedUrl,
        credentials: TEST_CREDS,
        nonce: nonce!,
        timestamp: timestamp!,
      }),
    );
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("classifies 401 and 403 as terminal authentication failures", async () => {
    for (const status of [401, 403]) {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ title: "Unauthorized" }), { status }),
      );
      await expect(
        fetchXPage({
          credentials: TEST_CREDS,
          userId: "370773112",
          cursor: null,
          maxResults: 10,
        }),
      ).rejects.toBeInstanceOf(XAuthError);
    }
  });

  it("reports 429 rate-limit reset information", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ title: "Too Many Requests" }), {
        status: 429,
        headers: { "x-rate-limit-reset": "1792000000" },
      }),
    );

    const err = await fetchXPage({
      credentials: TEST_CREDS,
      userId: "370773112",
      cursor: null,
      maxResults: 10,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(XRateLimitError);
    expect((err as XRateLimitError).status).toBe(429);
    expect((err as XRateLimitError).resetAtMs).toBe(1792000000 * 1000);
  });

  it("rejects malformed responses and does not retry", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ text: "missing id" }] }), { status: 200 }),
    );

    await expect(
      fetchXPage({
        credentials: TEST_CREDS,
        userId: "370773112",
        cursor: null,
        maxResults: 10,
      }),
    ).rejects.toThrow();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("marks 5xx errors as retryable XApiError without hidden retries", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("upstream error", { status: 503 }),
    );

    const err = await fetchXPage({
      credentials: TEST_CREDS,
      userId: "370773112",
      cursor: null,
      maxResults: 10,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(XApiError);
    expect((err as XApiError).status).toBe(503);
    expect((err as XApiError).retryable).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
