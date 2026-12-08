/**
 * AWS Signature Version 4 for S3, signed in the query string (a "presigned"
 * URL), with WebCrypto: no AWS SDK.  A URL signed this way carries no
 * `Authorization` or `x-amz-*` header, so a browser sends it with only
 * `Range` and needs no CORS preflight for it.
 *
 * Only `host` is signed and the payload is `UNSIGNED-PAYLOAD`, as AWS's own
 * presigners do for GET.  Requests signed in the same window of
 * SIGNING_WINDOW_MS share one signing time, so the same object has the same
 * URL for a few minutes and caches can reuse it.
 *
 * Checked against botocore's presigner (tests/aws_sigv4.test.ts).
 */

export interface AwsKeys {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
}

/** Requests signed within one window share a signing time (and so a URL). */
export const SIGNING_WINDOW_MS = 5 * 60_000;
/** How long a signed URL is good for, from its signing time: past the end of its window. */
export const SIGNED_URL_SECONDS = 15 * 60;

const encoder = new TextEncoder();

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

async function hmac(key: ArrayBuffer | Uint8Array, text: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, encoder.encode(text));
}

/** AWS's URI encoding: everything but A-Z a-z 0-9 - . _ ~ (and `/` in a path). */
export function uriEncode(text: string, keepSlash = false): string {
  let out = "";
  for (const byte of encoder.encode(text)) {
    const c = String.fromCharCode(byte);
    out += /[A-Za-z0-9\-._~]/.test(c) || (keepSlash && c === "/") ? c : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Signing keys, kept per secret, day and region (one HMAC chain a day). */
const signingKeys = new Map<string, Promise<ArrayBuffer>>();

function signingKey(secret: string, day: string, region: string): Promise<ArrayBuffer> {
  const id = `${secret}\n${day}\n${region}`;
  let key = signingKeys.get(id);
  if (key === undefined) {
    key = (async () => {
      const kDate = await hmac(encoder.encode(`AWS4${secret}`), day);
      const kRegion = await hmac(kDate, region);
      const kService = await hmac(kRegion, "s3");
      return hmac(kService, "aws4_request");
    })();
    if (signingKeys.size > 16) signingKeys.clear();
    signingKeys.set(id, key);
  }
  return key;
}

/** `20261204T100500Z` for a time in ms. */
export function amzDate(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** The start of the signing window holding `now`. */
export function signingTime(now: number): number {
  return Math.floor(now / SIGNING_WINDOW_MS) * SIGNING_WINDOW_MS;
}

/**
 * `url` signed for a GET with `keys`, at `time` (ms; by default the start of
 * the current window), good for `seconds`.
 */
export async function presign(url: string, keys: AwsKeys, options: { time?: number; seconds?: number; method?: string } = {}): Promise<string> {
  const u = new URL(url);
  const time = options.time ?? signingTime(Date.now());
  const seconds = options.seconds ?? SIGNED_URL_SECONDS;
  const date = amzDate(time);
  const day = date.slice(0, 8);
  const scope = `${day}/${keys.region}/s3/aws4_request`;

  const params: [string, string][] = [];
  for (const [k, v] of u.searchParams) params.push([k, v]);
  params.push(
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${keys.accessKeyId}/${scope}`],
    ["X-Amz-Date", date],
    ["X-Amz-Expires", String(seconds)],
    ["X-Amz-SignedHeaders", "host"],
  );
  if (keys.sessionToken) params.push(["X-Amz-Security-Token", keys.sessionToken]);
  const encoded = params.map(([k, v]) => [uriEncode(k), uriEncode(v)] as const);
  encoded.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const query = encoded.map(([k, v]) => `${k}=${v}`).join("&");

  const path = uriEncode(decode(u.pathname), true);
  const canonical = [options.method ?? "GET", path, query, `host:${u.host}`, "", "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", date, scope, await sha256Hex(canonical)].join("\n");
  const signature = hex(await hmac(await signingKey(keys.secretAccessKey, day, keys.region), toSign));
  return `${u.protocol}//${u.host}${path}?${query}&X-Amz-Signature=${signature}`;
}

/** A signed URL without its keys and signature, for messages. */
export function unsigned(url: string): string {
  const u = new URL(url);
  for (const k of [...u.searchParams.keys()]) if (k.startsWith("X-Amz-")) u.searchParams.delete(k);
  return u.toString();
}
