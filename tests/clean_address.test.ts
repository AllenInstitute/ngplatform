/**
 * Addresses and text made fit to leave the browser (src/core/clean_address.ts):
 * no kind of address keeps its sign-in, a name and password, a key or a
 * signed query, whatever scheme it has or is wrapped in.
 */
import { describe, expect, it } from "vitest";
import { cleanAddress, cleanText, cleanValue, hostOnly } from "../src/core/clean_address.js";
import { AWS_SIGN_IN, GOOGLE_SIGN_IN, MIDDLEAUTH_SIGN_IN, ngauthSignIn, PUBLIC_GS, PUBLIC_HTTP, PUBLIC_S3 } from "../src/core/source_auth.js";

const S3_SIGNED = "?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261224&X-Amz-Signature=5ECRET5ECRET";
const GS_SIGNED = "?X-Goog-Credential=me%40p.iam&X-Goog-Signature=5ECRET5ECRET";
const AZURE = "?sv=2024-11-04&sr=c&sig=5ECRET%3D";

/** Every kind of address src/core/source_auth.ts knows: how it is written, and what is left of it. */
const KINDS: [string, (plain: string) => string, string][] = [
  ["Cloud Storage, public", PUBLIC_GS.wrap, "gs://bucket/a/b.zarr"],
  ["Cloud Storage, a Google account", GOOGLE_SIGN_IN.wrap, "gs://bucket/a/b.zarr"],
  ["Cloud Storage, an ngauth server", ngauthSignIn("https://ngauth.example.org").wrap, "gs://bucket/a/b.zarr"],
  ["S3, public", PUBLIC_S3.wrap, "s3://bucket/a/b.zarr"],
  ["S3, the AWS sign-in", AWS_SIGN_IN.wrap, "s3://bucket/a/b.zarr"],
  ["a web server, public", PUBLIC_HTTP.wrap, "https://data.example.org:8443/a/b.zarr"],
  ["a web server, middleauth", MIDDLEAUTH_SIGN_IN.wrap, "https://data.example.org:8443/a/b.zarr"],
];

describe("cleanAddress", () => {
  for (const [what, wrap, plain] of KINDS) {
    it(`${what}: keeps where the data is, and nothing that opens it`, () => {
      const written = wrap(plain);
      expect(cleanAddress(written)).toBe(plain);
      for (const secret of [S3_SIGNED, GS_SIGNED, AZURE, "?token=5ECRET", "?api_key=5ECRET", "#access_token=5ECRET"]) {
        expect(cleanAddress(written + secret)).toBe(plain);
        // In a layer's source: a data source's name before it, pipeline steps behind it.
        expect(cleanAddress(`zarr3://${written}${secret}`)).toBe(`zarr3://${plain}`);
        expect(cleanAddress(`${written}${secret}|zip:a/|zarr3:`)).toBe(`${plain}|zip:a/|zarr3:`);
        expect(cleanAddress(`precomputed://${written}/seg${secret}`)).toBe(`precomputed://${plain}/seg`);
      }
      // A name and password (or a token alone) before the host.
      const at = written.lastIndexOf("://") + 3;
      for (const user of ["me:5ECRET@", "5ECRET@", "me%40x.org:5E:C@RET@"]) {
        expect(cleanAddress(written.slice(0, at) + user + written.slice(at))).toBe(plain);
      }
    });
  }

  it("leaves a plain address as it is", () => {
    for (const url of ["zarr3://https://h.org/x.ome.zarr/", "precomputed:https://h.org/x/", "n5:https://h.org/x.n5/", "local://annotations", "graphene://https://h.org/seg", "https://h.org/a@b/c.zarr|zarr2:", "http://localhost:5173/local/ab12/brain.nii.gz/"]) {
      expect(cleanAddress(url)).toBe(url);
    }
  });

  it("cuts the runner's random id (all that opens a served file) and a computed view's code (its source's address is in it)", () => {
    expect(cleanAddress("nifti://http://localhost:8765/stores/0123456789abcdef0123456789abcdef/brain.nii.gz")).toBe("nifti://http://localhost:8765/stores/…/brain.nii.gz");
    expect(cleanAddress("zarr3://https://app.org/virtual/ngp/q1YqzkjNyVGyUiqpLEhVqgUA/")).toBe("zarr3://https://app.org/virtual/ngp/…/");
  });
});

describe("hostOnly", () => {
  it("cuts an address to its host, a bucket's name too", () => {
    expect(hostOnly("zarr3://https://me:pw@data.example.org:8443/patients/x.zarr?token=1|zarr3:")).toBe("zarr3://https://data.example.org:8443/…");
    expect(hostOnly("gs+google://secret-project/a")).toBe("gs://…");
    expect(hostOnly("s3+aws://secret-project/a")).toBe("s3://…");
    expect(hostOnly("https://secret-project.s3.us-west-2.amazonaws.com/a")).toBe("https://….s3.us-west-2.amazonaws.com/…");
    expect(hostOnly("https://example.org")).toBe("https://example.org");
    expect(hostOnly("https://example.org/")).toBe("https://example.org/");
    expect(hostOnly("local://annotations")).toBe("local://annotations");
  });
});

describe("cleanText", () => {
  it("cleans every address in a text, and keeps the words round it", () => {
    expect(cleanText("Could not read https://h.org/x.zarr?sig=5ECRET: 403.")).toBe("Could not read https://h.org/x.zarr: 403.");
    expect(cleanText("Could not read (https://h.org/x.zarr?sig=5ECRET), nor gs+google://b/y.", true)).toBe("Could not read (https://h.org/…), nor gs://….");
  });

  it("keeps the app's own scripts and lines in a stack, which say where an error was", () => {
    const stack = "at f (https://app.org/ngplatform/assets/main-D3x_a.js:12:345)";
    expect(cleanText(stack, true)).toBe(stack);
    expect(cleanText("at f (http://localhost:5173/src/ui/shell.ts?t=17:12:3)", true)).toBe("at f (http://localhost:5173/src/ui/shell.ts:12:3)");
    expect(cleanText("https://app.org/patients/anna.json", true)).toBe("https://app.org/…");
  });

  it("takes out tokens, keys, passwords and accounts written in the text itself", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
    for (const text of ["Authorization: Bearer 5ECRET-5ECRET", 'token="5ECRET-5ECRET"', "refresh_token: 5ECRET-5ECRET", "secret_access_key=5ECRET-5ECRET", "password = 5ECRET-5ECRET", `got ${jwt}`, "ya29.a0Af_5ECRET-5ECRET", "AKIAIOSFODNN7EXAMPLE", "waits for anna@example.org to sign in"]) {
      expect(cleanText(text)).not.toMatch(/5ECRET|eyJ|AKIA|anna/);
      expect(cleanText(text)).toContain("(left out)");
    }
    // Ordinary words are not taken for one.
    for (const text of ["missing key: 0/c/1/2", "3 tokens of memory", "Signed in.", "The key is S"]) expect(cleanText(text)).toBe(text);
  });
});

describe("cleanValue", () => {
  it("cleans the strings of a value however deep, and drops what is named as a secret", () => {
    expect(
      cleanValue({ level: 2, source: "https://h.org/x?sig=5ECRET", steps: [{ url: "gs+google://b/f" }], token: "5ECRET", accessKeyId: "5ECRET", id: 12n, none: undefined, ids: new Uint8Array([1, 2]) }),
    ).toEqual({ level: 2, source: "https://h.org/x", steps: [{ url: "gs://b/f" }], token: "(left out)", accessKeyId: "(left out)", id: "12", ids: [1, 2] });
  });
});
