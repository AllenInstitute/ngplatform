/**
 * S3 sources and the AWS sign-in: `s3://` ↔ `s3+aws://` in a layer's source
 * (prefix and pipeline kept), rules for `s3://bucket/folder/`, and S3 kept
 * apart from Google Cloud Storage and web servers.
 */
import { describe, expect, it } from "vitest";
import { normalisePrefix, plainAddress, ruleFor, ruleSignIn, sourceWithRules, storageOf } from "../src/core/sign_in_rules.js";
import { AWS_SIGN_IN, GOOGLE_SIGN_IN, PUBLIC_GS, PUBLIC_HTTP, PUBLIC_S3, signInOf, withoutSignIn, withSignIn } from "../src/core/source_auth.js";

const SIGN_INS = [PUBLIC_GS, PUBLIC_S3, PUBLIC_HTTP, GOOGLE_SIGN_IN, AWS_SIGN_IN];

describe("S3 sources", () => {
  it("reads s3:// with the AWS sign-in and back, keeping the rest", () => {
    expect(withSignIn("zarr2://s3://b/private/A/x.zarr/|zarr2:", AWS_SIGN_IN)).toBe("zarr2://s3+aws://b/private/A/x.zarr/|zarr2:");
    expect(withSignIn("s3+aws://b/private/A/x.zarr/|zarr2:", PUBLIC_S3)).toBe("s3://b/private/A/x.zarr/|zarr2:");
    expect(withoutSignIn("s3+aws://b/p/|zarr3:")).toBe("s3://b/p/|zarr3:");
  });
  it("never moves S3 data to another storage's sign-in", () => {
    expect(withSignIn("s3://b/p/", GOOGLE_SIGN_IN)).toBeUndefined();
    expect(withSignIn("gs://b/p/", AWS_SIGN_IN)).toBeUndefined();
    expect(withSignIn("https://h/p/", AWS_SIGN_IN)).toBeUndefined();
  });
  it("says which sign-in a source uses", () => {
    expect(signInOf("s3+aws://b/p/|zarr2:", SIGN_INS)?.signIn.id).toBe("aws");
    expect(signInOf("s3://b/p/", SIGN_INS)?.signIn).toBe(PUBLIC_S3);
  });
});

describe("rules for S3", () => {
  it("compares S3 addresses as plain s3:// ones", () => {
    expect(plainAddress("zarr2://s3+aws://B/private/A/x.zarr/|zarr2:", SIGN_INS)).toBe("s3://b/private/A/x.zarr/");
    expect(normalisePrefix("s3+aws://b/private/A")).toBe("s3://b/private/A/");
    expect(storageOf("s3://b/")).toBe("s3");
  });
  it("gives a pasted s3:// source the AWS sign-in its rule names, the longest rule winning", () => {
    const rules = [
      { prefix: "s3://b/", signIn: "public" },
      { prefix: "s3://b/private/", signIn: "aws" },
    ];
    expect(ruleSignIn(ruleFor(rules, "s3://b/private/A/x.zarr/")!, SIGN_INS)).toBe(AWS_SIGN_IN);
    expect(sourceWithRules("s3://b/private/A/x.zarr/|zarr2:", rules, SIGN_INS)).toBe("s3+aws://b/private/A/x.zarr/|zarr2:");
    expect(sourceWithRules("s3://b/public/x.zarr/", rules, SIGN_INS)).toBe("s3://b/public/x.zarr/");
  });
  it("does not let an AWS rule name a Google bucket", () => {
    expect(ruleSignIn({ prefix: "gs://b/", signIn: "aws" }, SIGN_INS)).toBeUndefined();
  });
});

describe("readers that fetch", () => {
  it("send s3+aws:// through the app's signed-in route", async () => {
    const { readableSource } = await import("../src/virtual/computed.js");
    const { meshSourceOf } = await import("../src/sdk/sources.js");
    const base = "https://app.example/ngp/";
    expect(readableSource("s3+aws://b/private/A/x.zarr/|zarr2:", base)).toBe(`${base}s3-aws/b/private/A/x.zarr/|zarr2:`);
    expect(meshSourceOf("precomputed://s3+aws://b/private/A/seg|neuroglancer-precomputed:", base)).toEqual({ volume: `${base}s3-aws/b/private/A/seg/`, signIn: { kind: "aws" } });
  });
  it("split the worker's route into bucket, key and query", async () => {
    const { awsRouteParts, prefixesOf, routeOf } = await import("../src/sw_parts.js");
    const prefixes = prefixesOf("https://app.example/ngp/");
    const url = new URL("https://app.example/ngp/s3-aws/b/private/A/x%20y/c/0?list-type=2&prefix=private%2FA%2F");
    expect(routeOf(url.pathname, prefixes)).toBe("aws");
    expect(awsRouteParts(url, prefixes.aws)).toEqual({ bucket: "b", key: "private/A/x y/c/0", query: "list-type=2&prefix=private%2FA%2F" });
  });
});
