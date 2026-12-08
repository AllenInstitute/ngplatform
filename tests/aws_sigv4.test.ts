/**
 * S3 requests signed in the query string: AWS's published example, and URLs
 * signed by botocore (AWS's Python SDK) with a session token, an awkward key
 * and a listing query, which must get the same signature.
 */
import { describe, expect, it } from "vitest";
import { amzDate, presign, signingTime, SIGNING_WINDOW_MS, unsigned, uriEncode } from "../src/engine/aws_sigv4.js";

const EXAMPLE = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };

function signature(url: string) {
  return new URL(url).searchParams.get("X-Amz-Signature");
}

describe("presign", () => {
  it("matches AWS's example of a URL signed in its query string", async () => {
    // https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
    const url = await presign("https://examplebucket.s3.amazonaws.com/test.txt", { ...EXAMPLE, region: "us-east-1" }, {
      time: Date.UTC(2013, 4, 24),
      seconds: 86400,
    });
    expect(signature(url)).toBe("aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  });

  // Signed by botocore 1.43 (S3SigV4QueryAuth, eu-north-1, 900 s) at 2026-12-04T11:09:02Z.
  // S3 signs the path as sent, so botocore was given the path as presign
  // sends it (AWS's encoding: `(`, `)` and `!` encoded); a browser would
  // leave them as they are.
  const time = Date.UTC(2026, 11, 4, 11, 9, 2);
  const keys = { ...EXAMPLE, sessionToken: "FQoGZXIvYXdzEXAMPLE+token/with=chars", region: "eu-north-1" };
  const host = "https://examplebucket.s3.eu-north-1.amazonaws.com";
  it("sends the path in AWS's encoding", async () => {
    const url = await presign(`${host}/private/data%20set/a~b(c)!/c/0/0/0`, keys, { time });
    expect(new URL(url).pathname).toBe("/private/data%20set/a~b%28c%29%21/c/0/0/0");
  });
  it.each([
    ["/private/data%20set/a~b(c)!/c/0/0/0", "266745033fca89adfc05cb0101d17b59a22255647ff1ba444c502312e35dd80e"],
    ["/?list-type=2&prefix=private%2FA%2F&delimiter=%2F", "fd4bd6f153555ece3dcecca2f332bc878ce755429e75515b108ff54e52abbf00"],
    ["/private/x.zarr/zarr.json", "e132730f9463a1ea62fdee5d2f75991a916797b4a04f66e2db08d6564c36ff9a"],
  ])("matches botocore for %s", async (path, expected) => {
    const url = await presign(host + path, keys, { time, seconds: 900 });
    expect(signature(url)).toBe(expected);
    expect(new URL(url).searchParams.get("X-Amz-Security-Token")).toBe(keys.sessionToken);
  });

  it("keeps the listing's own query and the object's path", async () => {
    const url = await presign(`${host}/?list-type=2&prefix=private%2FA%2F`, keys, { time });
    const u = new URL(url);
    expect(u.pathname).toBe("/");
    expect(u.searchParams.get("list-type")).toBe("2");
    expect(u.searchParams.get("prefix")).toBe("private/A/");
    expect(unsigned(url)).toBe(`${host}/?list-type=2&prefix=private%2FA%2F`);
  });

  it("gives one URL within a signing window and a new one after it", async () => {
    const start = signingTime(Date.UTC(2026, 11, 4, 10, 1));
    const a = await presign(`${host}/k`, keys, { time: signingTime(start + 1000) });
    const b = await presign(`${host}/k`, keys, { time: signingTime(start + SIGNING_WINDOW_MS - 1) });
    const c = await presign(`${host}/k`, keys, { time: signingTime(start + SIGNING_WINDOW_MS) });
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });
});

describe("parts", () => {
  it("encodes as AWS does", () => {
    expect(uriEncode("a b/c~d(e)+=*")).toBe("a%20b%2Fc~d%28e%29%2B%3D%2A");
    expect(uriEncode("a b/c", true)).toBe("a%20b/c");
    expect(uriEncode("é")).toBe("%C3%A9");
  });
  it("writes the date as AWS does", () => {
    expect(amzDate(Date.UTC(2013, 4, 24))).toBe("20130524T000000Z");
  });
});
