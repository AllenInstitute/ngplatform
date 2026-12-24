/**
 * The fetch behind s3+aws://: each request is signed in its query string at
 * the bucket's region, keys S3 calls expired are renewed and the request
 * tried again, other refusals are final, keys close to expiring are renewed
 * first, and no error message carries a signed URL.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AwsCredentials, bucketBaseUrl, fetchWithAws, regional, RENEW_BEFORE_MS } from "../src/engine/aws_s3.js";
import { AwsCredentialsProvider, type AwsKeySource } from "../src/engine/aws_credentials.js";
import { presign, signingTime } from "../src/engine/aws_sigv4.js";
import { HttpError } from "neuroglancer/unstable/util/http_request.js";

const NOW = Date.UTC(2026, 11, 4, 12);

function keys(n: number, expiration = NOW + 3600_000): AwsCredentials {
  return {
    accessKeyId: `ASIA${n}`,
    secretAccessKey: `secret${n}`,
    sessionToken: `token${n}`,
    region: "eu-north-1",
    folder: "s3://b/private/A/",
    expiration,
    email: "a@example.org",
  };
}

function source(first: AwsCredentials) {
  const calls: (AwsCredentials["refused"] | undefined)[] = [];
  let n = 1;
  const s: AwsKeySource = {
    async keysFor(_url, _signal, refused) {
      calls.push(refused?.refused);
      return refused === undefined ? first : keys(++n);
    },
    waitForSignIn: async () => {},
    signIn: async () => {},
    configured: () => true,
  };
  return { s, calls };
}

function s3Error(status: number, code: string) {
  return new Response(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>m</Message></Error>`, { status });
}

afterEach(() => vi.unstubAllGlobals());

describe("fetchWithAws", () => {
  const provider = (s: AwsKeySource) => new AwsCredentialsProvider(s, { bucket: "b", path: "private/A/x.zarr/" }, () => NOW);

  it("signs at the bucket's region, in the query string, with no extra headers", async () => {
    const fetch = vi.fn(async (_url: RequestInfo, _init?: RequestInit) => new Response("ok"));
    vi.stubGlobal("fetch", fetch);
    const { s } = source(keys(1));
    await fetchWithAws(provider(s), () => NOW)("https://b.s3.amazonaws.com/private/A/x.zarr/zarr.json", { headers: { range: "bytes=0-9" } });
    const url = new URL(fetch.mock.calls[0][0] as string);
    expect(url.host).toBe("b.s3.eu-north-1.amazonaws.com");
    expect(url.searchParams.get("X-Amz-Credential")).toMatch(/^ASIA1\/20261204\/eu-north-1\/s3\/aws4_request$/);
    expect(url.searchParams.get("X-Amz-Security-Token")).toBe("token1");
    expect([...new Headers(fetch.mock.calls[0][1]!.headers).keys()]).toEqual(["range"]);
  });

  it("signs for the method it asks with: S3 refuses a HEAD signed as a GET", async () => {
    const fetch = vi.fn(async (_url: RequestInfo, _init?: RequestInit) => new Response(null));
    vi.stubGlobal("fetch", fetch);
    const { s } = source(keys(1));
    const url = "https://b.s3.amazonaws.com/private/A/x.zarr/zarr.json";
    await fetchWithAws(provider(s), () => NOW)(url, { method: "HEAD" });
    await fetchWithAws(provider(s), () => NOW)(url);
    const signed = (method: string) => presign(regional(url, "eu-north-1"), keys(1), { time: signingTime(NOW), method });
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([await signed("HEAD"), await signed("GET")]);
    expect(await signed("HEAD")).not.toBe(await signed("GET"));
  });

  it("renews keys S3 calls expired and tries again", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(s3Error(400, "ExpiredToken")).mockResolvedValueOnce(new Response("ok"));
    vi.stubGlobal("fetch", fetch);
    const { s, calls } = source(keys(1));
    const response = await fetchWithAws(provider(s), () => NOW)("https://b.s3.amazonaws.com/private/A/x.zarr/zarr.json");
    expect(await response.text()).toBe("ok");
    expect(calls).toEqual([undefined, "expired"]);
    expect(new URL(fetch.mock.calls[1][0]).searchParams.get("X-Amz-Security-Token")).toBe("token2");
  });

  it("takes any other refusal as final, without the keys in its message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => s3Error(403, "AccessDenied")));
    const { s, calls } = source(keys(1));
    const error = await fetchWithAws(provider(s), () => NOW)("https://b.s3.amazonaws.com/private/B/zarr.json").catch((e) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.status).toBe(403);
    expect(error.url).toBe("https://b.s3.eu-north-1.amazonaws.com/private/B/zarr.json");
    expect(error.message).not.toMatch(/X-Amz|token1|secret1/);
    expect(error.message).toContain("AccessDenied");
    expect(error.message).toContain("s3://b/private/A/");
    expect(calls).toEqual([undefined]);
  });

  it("leaves a 404 as a 404", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => s3Error(404, "NoSuchKey")));
    const { s } = source(keys(1));
    const error = await fetchWithAws(provider(s), () => NOW)("https://b.s3.amazonaws.com/private/A/x.zarr/c/9").catch((e) => e);
    expect(error.status).toBe(404);
  });

  it("renews keys close to expiring before using them", async () => {
    const fetch = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetch);
    const { s, calls } = source(keys(1, NOW + RENEW_BEFORE_MS - 1));
    await fetchWithAws(provider(s), () => NOW)("https://b.s3.amazonaws.com/private/A/x.zarr/zarr.json");
    expect(calls).toEqual([undefined, "stale"]);
    expect(new URL((fetch.mock.calls[0] as unknown as [string])[0]).searchParams.get("X-Amz-Security-Token")).toBe("token2");
  });
});

describe("addresses", () => {
  it("reads a dotted bucket by path, others by host", () => {
    expect(bucketBaseUrl("b")).toEqual({ url: "https://b.s3.amazonaws.com/", virtualHosted: true });
    expect(bucketBaseUrl("a.b")).toEqual({ url: "https://s3.amazonaws.com/a.b/", virtualHosted: false });
  });
  it("moves both to the bucket's region", () => {
    expect(regional("https://b.s3.amazonaws.com/k?list-type=2", "eu-north-1")).toBe("https://b.s3.eu-north-1.amazonaws.com/k?list-type=2");
    expect(regional("https://s3.amazonaws.com/a.b/k", "eu-north-1")).toBe("https://s3.eu-north-1.amazonaws.com/a.b/k");
  });
});

describe("S3 listing without DOMParser", () => {
  it("reads prefixes, keys and the continuation token, entities decoded", async () => {
    const { parseListing, listingUrl } = await import("../src/engine/s3_listing.js");
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>b</Name><Prefix>p/</Prefix>
<Contents><Key>p/zarr.json</Key><Size>3</Size></Contents><Contents><Key>p/a&amp;b</Key></Contents>
<CommonPrefixes><Prefix>p/0/</Prefix></CommonPrefixes><CommonPrefixes><Prefix>p/1 x/</Prefix></CommonPrefixes>
<IsTruncated>true</IsTruncated><NextContinuationToken>tok/=</NextContinuationToken></ListBucketResult>`;
    expect(parseListing(xml)).toEqual({ prefixes: ["p/0/", "p/1 x/"], keys: ["p/zarr.json", "p/a&b"], next: "tok/=" });
    expect(() => parseListing("<Error><Code>AccessDenied</Code></Error>")).toThrow();
    expect(listingUrl("https://b.s3.amazonaws.com/", "p/", "t")).toBe("https://b.s3.amazonaws.com/?list-type=2&prefix=p%2F&delimiter=%2F&continuation-token=t");
  });
});
