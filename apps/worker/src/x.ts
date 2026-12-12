import { z } from "zod";

const XUrlEntitySchema = z.object({
  url: z.string().optional(),
  expanded_url: z.string().optional(),
  unwound_url: z.string().optional(),
  display_url: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  media_key: z.string().optional(),
});

const XEntitiesSchema = z.object({
  urls: z.array(XUrlEntitySchema).optional(),
});

const XNoteSchema = z.object({
  text: z.string(),
  entities: XEntitiesSchema.optional(),
});

const XRawPostSchema = z.object({
  id: z.string().min(1),
  text: z.string(),
  author_id: z.string().optional(),
  created_at: z.string().optional(),
  entities: XEntitiesSchema.optional(),
  note_tweet: XNoteSchema.optional(),
  note_post: XNoteSchema.optional(),
  referenced_tweets: z
    .array(
      z.object({
        id: z.string().min(1),
        type: z.string(),
      }),
    )
    .optional(),
});

const XUserSchema = z.object({
  id: z.string().min(1),
  username: z.string().optional(),
  name: z.string().optional(),
});

export const XPageSchema = z.object({
  data: z.array(XRawPostSchema).default([]),
  includes: z
    .object({
      users: z.array(XUserSchema).optional(),
      tweets: z.array(XRawPostSchema).optional(),
      posts: z.array(XRawPostSchema).optional(),
    })
    .optional(),
  meta: z
    .object({
      next_token: z.string().optional(),
      result_count: z.number().optional(),
    })
    .optional(),
});

export type XPage = z.infer<typeof XPageSchema>;
type XRawPost = z.infer<typeof XRawPostSchema>;
type XUrlEntity = z.infer<typeof XUrlEntitySchema>;

export interface XPost {
  id: string;
  url: string;
  title: string;
  text: string;
  author: string | null;
  publishedAt: string | null;
  links: { url: string; title: string | null; description: string | null }[];
  quote: { url: string; text: string; author: string | null } | null;
}

export interface XCredentials {
  consumerKey: string;
  consumerSecret: string;
  accessToken: string;
  accessTokenSecret: string;
}

export class XAuthError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "XAuthError";
    this.status = status;
  }
}

export class XRateLimitError extends Error {
  readonly status = 429;
  readonly resetAtMs: number | null;
  constructor(resetAtMs: number | null, message: string) {
    super(message);
    this.name = "XRateLimitError";
    this.resetAtMs = resetAtMs;
  }
}

export class XApiError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(status: number, retryable: boolean, message: string) {
    super(message);
    this.name = "XApiError";
    this.status = status;
    this.retryable = retryable;
  }
}

export function xPostUrl(id: string): string {
  return `https://x.com/i/status/${id}`;
}

export function xUserIdFromAccessToken(accessToken: string): string {
  const userId = accessToken.split("-")[0]?.trim() ?? "";
  if (!/^\d+$/.test(userId)) {
    throw new Error("X_ACCESS_TOKEN must begin with numeric user ID");
  }
  return userId;
}

const rfc3986Encode = (value: string): string =>
  encodeURIComponent(value).replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase());

function sha1(input: Uint8Array): Uint8Array {
  const bitLen = input.length * 8;
  const paddedLen = Math.ceil((input.length + 9) / 64) * 64;
  const msg = new Uint8Array(paddedLen);
  msg.set(input);
  msg[input.length] = 0x80;
  const view = new DataView(msg.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 80; i++) {
      const n = w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!;
      w[i] = (n << 1) | (n >>> 31);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]!) >>> 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  const digest = new Uint8Array(20);
  const out = new DataView(digest.buffer);
  out.setUint32(0, h0, false);
  out.setUint32(4, h1, false);
  out.setUint32(8, h2, false);
  out.setUint32(12, h3, false);
  out.setUint32(16, h4, false);
  return digest;
}

function hmacSha1Base64(keyStr: string, messageStr: string): string {
  const encoder = new TextEncoder();
  let keyBytes = encoder.encode(keyStr);
  if (keyBytes.length > 64) keyBytes = sha1(keyBytes);
  const blockKey = new Uint8Array(64);
  blockKey.set(keyBytes);

  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    ipad[i] = blockKey[i]! ^ 0x36;
    opad[i] = blockKey[i]! ^ 0x5c;
  }

  const msgBytes = encoder.encode(messageStr);
  const innerInput = new Uint8Array(64 + msgBytes.length);
  innerInput.set(ipad, 0);
  innerInput.set(msgBytes, 64);
  const innerHash = sha1(innerInput);

  const outerInput = new Uint8Array(64 + 20);
  outerInput.set(opad, 0);
  outerInput.set(innerHash, 64);
  const digest = sha1(outerInput);

  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function randomNonceHex(bytes = 16): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function signXRequest(input: {
  url: URL;
  credentials: XCredentials;
  nonce: string;
  timestamp: string;
  method?: string;
}): string {
  const method = (input.method ?? "GET").toUpperCase();
  const oauth: Record<string, string> = {
    oauth_consumer_key: input.credentials.consumerKey,
    oauth_nonce: input.nonce,
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: input.timestamp,
    oauth_token: input.credentials.accessToken,
    oauth_version: "1.0",
  };

  const pairs: [string, string][] = [];
  for (const [k, v] of input.url.searchParams.entries()) {
    pairs.push([rfc3986Encode(k), rfc3986Encode(v)]);
  }
  for (const [k, v] of Object.entries(oauth)) {
    pairs.push([rfc3986Encode(k), rfc3986Encode(v)]);
  }
  pairs.sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : av > bv ? 1 : 0) : ak < bk ? -1 : 1));

  const paramString = pairs.map(([k, v]) => `${k}=${v}`).join("&");
  const baseUrl = `${input.url.origin}${input.url.pathname}`;
  const baseString = `${method}&${rfc3986Encode(baseUrl)}&${rfc3986Encode(paramString)}`;
  const signingKey = `${rfc3986Encode(input.credentials.consumerSecret)}&${rfc3986Encode(input.credentials.accessTokenSecret)}`;
  oauth.oauth_signature = hmacSha1Base64(signingKey, baseString);

  return (
    "OAuth " +
    Object.entries(oauth)
      .map(([k, v]) => `${rfc3986Encode(k)}="${rfc3986Encode(v)}"`)
      .join(", ")
  );
}

const BOOKMARK_TWEET_FIELDS =
  "created_at,author_id,conversation_id,entities,note_tweet,public_metrics,attachments";
const BOOKMARK_EXPANSIONS = "author_id,referenced_tweets.id,attachments.media_keys";
const BOOKMARK_USER_FIELDS = "username,name";
const BOOKMARK_MEDIA_FIELDS = "type,url,preview_image_url,alt_text";

function parseRateLimitResetMs(headers: Headers): number | null {
  const reset = headers.get("x-rate-limit-reset");
  if (reset && /^\d+$/.test(reset.trim())) {
    return Number(reset.trim()) * 1000;
  }
  const retryAfter = headers.get("retry-after");
  if (retryAfter && /^\d+$/.test(retryAfter.trim())) {
    return Date.now() + Number(retryAfter.trim()) * 1000;
  }
  return null;
}

export async function fetchXPage(input: {
  credentials: XCredentials;
  userId: string;
  cursor: string | null;
  maxResults: number;
}): Promise<XPage> {
  const url = new URL(`https://api.x.com/2/users/${encodeURIComponent(input.userId)}/bookmarks`);
  url.searchParams.set("max_results", String(input.maxResults));
  url.searchParams.set("tweet.fields", BOOKMARK_TWEET_FIELDS);
  url.searchParams.set("expansions", BOOKMARK_EXPANSIONS);
  url.searchParams.set("user.fields", BOOKMARK_USER_FIELDS);
  url.searchParams.set("media.fields", BOOKMARK_MEDIA_FIELDS);
  if (input.cursor) {
    url.searchParams.set("pagination_token", input.cursor);
  }

  const authorization = signXRequest({
    url,
    credentials: input.credentials,
    nonce: randomNonceHex(),
    timestamp: Math.floor(Date.now() / 1000).toString(),
  });

  const response = await fetch(url, {
    headers: { Authorization: authorization },
    signal: AbortSignal.timeout(30_000),
  });

  if (response.status === 401 || response.status === 403) {
    const body = (await response.text().catch(() => "")).slice(0, 300);
    throw new XAuthError(response.status, `X API auth failed (${response.status}): ${body || response.statusText}`);
  }
  if (response.status === 429) {
    const resetAtMs = parseRateLimitResetMs(response.headers);
    await response.body?.cancel();
    const resetSuffix = resetAtMs ? ` (reset at ${new Date(resetAtMs).toISOString()})` : "";
    throw new XRateLimitError(resetAtMs, `X API rate limited (429)${resetSuffix}`);
  }
  if (!response.ok) {
    const body = (await response.text().catch(() => "")).slice(0, 300);
    throw new XApiError(
      response.status,
      response.status >= 500,
      `X API HTTP ${response.status}: ${body || response.statusText}`,
    );
  }

  let rawJson: unknown;
  try {
    rawJson = await response.json();
  } catch (error) {
    throw new Error(`X API returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }

  return XPageSchema.parse(rawJson);
}

function postBodyText(raw: XRawPost): string {
  return raw.note_tweet?.text ?? raw.note_post?.text ?? raw.text;
}

function isStatusLinkToId(candidateUrl: string, postId: string): boolean {
  try {
    const parsed = new URL(candidateUrl);
    const host = parsed.hostname.toLowerCase();
    if (host !== "x.com" && host !== "www.x.com" && host !== "twitter.com" && host !== "www.twitter.com") {
      return false;
    }
    return parsed.pathname.includes(`/status/${postId}`);
  } catch {
    return false;
  }
}

function extractLinks(raw: XRawPost, quotedId: string | null): XPost["links"] {
  const noteUrls = raw.note_tweet?.entities?.urls ?? raw.note_post?.entities?.urls;
  const postUrls = raw.entities?.urls ?? [];

  // Enrich note_tweet/note_post URL entities with unwound_url/title/description from post.entities.urls when available.
  const metadataByKey = new Map<string, XUrlEntity>();
  for (const entity of postUrls) {
    if (entity.url) metadataByKey.set(entity.url, entity);
    if (entity.expanded_url) metadataByKey.set(entity.expanded_url, entity);
  }

  const primary = noteUrls ?? postUrls;
  const seen = new Set<string>();
  const links: XPost["links"] = [];

  for (const entity of primary) {
    if (entity.media_key) continue;
    const enriched =
      (entity.url ? metadataByKey.get(entity.url) : undefined) ??
      (entity.expanded_url ? metadataByKey.get(entity.expanded_url) : undefined);
    if (enriched?.media_key) continue;

    const resolvedUrl =
      entity.unwound_url ??
      enriched?.unwound_url ??
      entity.expanded_url ??
      enriched?.expanded_url ??
      entity.url;
    if (!resolvedUrl) continue;
    if (isStatusLinkToId(resolvedUrl, raw.id)) continue;
    if (quotedId && isStatusLinkToId(resolvedUrl, quotedId)) continue;
    if (seen.has(resolvedUrl)) continue;
    seen.add(resolvedUrl);

    const title = entity.title?.trim() || enriched?.title?.trim() || null;
    const description = entity.description?.trim() || enriched?.description?.trim() || null;
    links.push({ url: resolvedUrl, title, description });
  }

  return links;
}

function buildTitle(author: string | null, text: string): string {
  const snippet = text.replace(/\s+/g, " ").trim().slice(0, 80);
  if (author && snippet) return `${author}: ${snippet}`;
  if (author) return author;
  return snippet || "X post";
}

export function normalizeXPage(page: XPage): XPost[] {
  const users = new Map<string, string>();
  for (const user of page.includes?.users ?? []) {
    const label = user.username ? `@${user.username}` : user.name?.trim();
    if (label) users.set(user.id, label);
  }

  const includedPosts = new Map<string, XRawPost>();
  for (const post of [...(page.includes?.tweets ?? []), ...(page.includes?.posts ?? [])]) {
    includedPosts.set(post.id, post);
  }

  return page.data.map((raw) => {
    const text = postBodyText(raw);
    const author = raw.author_id ? (users.get(raw.author_id) ?? null) : null;
    const publishedAt = raw.created_at ?? null;
    const quotedRef = raw.referenced_tweets?.find((ref) => ref.type === "quoted");
    const quotedRaw = quotedRef ? includedPosts.get(quotedRef.id) : undefined;
    const quote = quotedRaw
      ? {
          url: xPostUrl(quotedRaw.id),
          text: postBodyText(quotedRaw),
          author: quotedRaw.author_id ? (users.get(quotedRaw.author_id) ?? null) : null,
        }
      : null;

    return {
      id: raw.id,
      url: xPostUrl(raw.id),
      title: buildTitle(author, text),
      text,
      author,
      publishedAt,
      links: extractLinks(raw, quotedRef?.id ?? null),
      quote,
    };
  });
}

export function renderXPost(post: XPost): string {
  const lines: string[] = [];
  const meta: string[] = [];
  if (post.author) meta.push(`Author: ${post.author}`);
  if (post.publishedAt) meta.push(`Published: ${post.publishedAt}`);
  meta.push(`URL: ${post.url}`);
  lines.push(meta.join("\n"));
  lines.push("");
  lines.push(post.text.trim());

  if (post.quote) {
    lines.push("");
    lines.push("## Quoted post");
    const quoteMeta = [post.quote.author, post.quote.url].filter(Boolean).join(" — ");
    if (quoteMeta) lines.push(quoteMeta);
    lines.push("");
    for (const qLine of post.quote.text.trim().split("\n")) {
      lines.push(`> ${qLine}`);
    }
  }

  if (post.links.length) {
    lines.push("");
    lines.push("## Links");
    for (const link of post.links) {
      const label = link.title ? `[${link.title}](${link.url})` : link.url;
      lines.push(link.description ? `- ${label} — ${link.description}` : `- ${label}`);
    }
  }

  return lines.join("\n").trim() + "\n";
}
