/**
 * The AWS sign-in: Cognito's window with PKCE and a returned code, renewal
 * from the refresh token, keys kept per invited folder (the longest holding
 * an address), a refused folder named, an expired sign-in waited for, and
 * sign-out revoking the refresh token.
 */
import { describe, expect, it } from "vitest";
import { type AwsEnvironment, AwsSignIn, base64url, coveringFolder, SESSION_KEY } from "../src/platform/aws_auth.js";
import { RETURN_MESSAGE } from "../src/platform/aws_return.js";

const CONFIG = {
  region: "eu-north-1",
  userPoolId: "eu-north-1_X",
  clientId: "client",
  cognitoDomain: "https://login.example",
  keyServiceUrl: "https://keys.example",
};

function idToken(email: string) {
  const part = (o: object) => base64url(new TextEncoder().encode(JSON.stringify(o)));
  return `${part({ alg: "none" })}.${part({ email, token_use: "id" })}.sig`;
}

interface Call {
  url: string;
  init?: RequestInit;
}

function environment(answer: (call: Call) => Response) {
  const store = new Map<string, string>();
  const calls: Call[] = [];
  let listener: Parameters<AwsEnvironment["onMessage"]>[0] = () => {};
  let opened: string | undefined;
  let clock = Date.UTC(2026, 11, 4, 12);
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  const env: AwsEnvironment = {
    storage,
    settings: storage,
    fetch: (async (url: string, init?: RequestInit) => {
      const call = { url: String(url), init };
      calls.push(call);
      return answer(call);
    }) as typeof fetch,
    now: () => clock,
    origin: "https://app.example",
    returnUrl: "https://app.example/aws-signed-in.html",
    openWindow: () => ({ navigate: (url) => void (opened = url), source: {} }),
    onMessage: (l) => {
      listener = l;
      return () => {};
    },
    onStorage: () => () => {},
    randomBytes: (n) => new Uint8Array(n).fill(7),
  };
  return {
    env,
    store,
    calls,
    opened: () => opened,
    post: (data: unknown, origin = "https://app.example") => listener({ origin, source: undefined, data }),
    advance: (ms: number) => void (clock += ms),
  };
}

const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function service(options: { folders?: string[]; refresh?: "ok" | "invalid_grant" } = {}) {
  let n = 0;
  return (call: Call): Response => {
    if (call.url.endsWith("/oauth2/token")) {
      const form = new URLSearchParams(String(call.init?.body));
      if (form.get("grant_type") === "refresh_token" && options.refresh === "invalid_grant") return json({ error: "invalid_grant" }, 400);
      return json({ id_token: idToken("A@Example.org"), refresh_token: form.get("grant_type") === "authorization_code" ? "refresh" : undefined, expires_in: 3600 });
    }
    if (call.url.endsWith("/oauth2/revoke")) return new Response("", { status: 200 });
    if (call.url.endsWith("/folders")) return json({ email: "a@example.org", folders: options.folders ?? ["s3://b/private/A/"] });
    if (call.url.endsWith("/keys")) {
      const { bucket, path } = JSON.parse(String(call.init?.body));
      const url = `s3://${bucket}/${path}`;
      const folder = coveringFolder(options.folders ?? ["s3://b/private/A/"], url);
      if (folder === undefined) return json({ error: "not invited" }, 403);
      n++;
      return json({ folder, region: "eu-north-1", accessKeyId: `ASIA${n}`, secretAccessKey: "s", sessionToken: "t", expiration: new Date(Date.UTC(2026, 11, 4, 13) + n * 1000).toISOString() });
    }
    return new Response("?", { status: 500 });
  };
}

async function signedIn(options: Parameters<typeof service>[0] = {}) {
  const e = environment(service(options));
  const aws = new AwsSignIn(e.env, CONFIG);
  const signing = aws.signIn();
  // The window goes to Cognito once the PKCE challenge is made.
  while (e.opened() === undefined) await new Promise((r) => setTimeout(r, 0));
  const state = new URL(e.opened()!).searchParams.get("state");
  e.post({ type: RETURN_MESSAGE, code: "the-code", state });
  await signing;
  return { aws, ...e };
}

describe("signing in", () => {
  it("sends Cognito a PKCE challenge and exchanges the code with its verifier", async () => {
    const { aws, opened, calls } = await signedIn();
    const authorize = new URL(opened()!);
    expect(authorize.origin + authorize.pathname).toBe("https://login.example/oauth2/authorize");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("redirect_uri")).toBe("https://app.example/aws-signed-in.html");
    expect(authorize.searchParams.get("scope")).toBe("openid email");
    const exchange = new URLSearchParams(String(calls[0].init?.body));
    expect(exchange.get("grant_type")).toBe("authorization_code");
    expect(exchange.get("code")).toBe("the-code");
    expect(exchange.get("code_verifier")).toBe(base64url(new Uint8Array(32).fill(7)));
    expect(aws.state()).toBe("signed-in");
    expect(aws.email()).toBe("a@example.org");
  });

  it("ignores a code from another origin or another sign-in", async () => {
    const e = environment(service());
    const aws = new AwsSignIn(e.env, CONFIG);
    let done = false;
    void aws.signIn().then(() => (done = true));
    while (e.opened() === undefined) await new Promise((r) => setTimeout(r, 0));
    const state = new URL(e.opened()!).searchParams.get("state");
    e.post({ type: RETURN_MESSAGE, code: "x", state }, "https://evil.example");
    e.post({ type: RETURN_MESSAGE, code: "x", state: "other" });
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toBe(false);
    expect(aws.state()).toBe("signed-out");
  });

  it("is unconfigured without the site's settings", () => {
    const e = environment(service());
    expect(new AwsSignIn(e.env, {}).state()).toBe("unconfigured");
  });
});

describe("keys", () => {
  it("keeps one set per invited folder, the longest holding the address", async () => {
    const { aws, calls } = await signedIn({ folders: ["s3://b/private/", "s3://b/private/A/"] });
    const a = await aws.keysFor("s3://b/private/A/x.zarr/");
    const again = await aws.keysFor("s3://b/private/A/x.zarr/0/");
    const other = await aws.keysFor("s3://b/private/B/");
    expect(a.folder).toBe("s3://b/private/A/");
    expect(again.accessKeyId).toBe(a.accessKeyId);
    expect(other.folder).toBe("s3://b/private/");
    expect(calls.filter((c) => c.url.endsWith("/keys")).length).toBe(2);
    expect(new Headers(calls.find((c) => c.url.endsWith("/keys"))!.init!.headers).get("authorization")).toMatch(/^Bearer /);
  });

  it("asks for new keys when S3 refused the old ones", async () => {
    const { aws } = await signedIn();
    const a = await aws.keysFor("s3://b/private/A/x/");
    const b = await aws.keysFor("s3://b/private/A/x/", undefined, { ...a, refused: "expired" });
    expect(b.accessKeyId).not.toBe(a.accessKeyId);
  });

  it("names the folder a person is not invited to", async () => {
    const { aws } = await signedIn();
    await expect(aws.keysFor("s3://b/private/B/")).rejects.toThrow(/a@example.org is not invited to read s3:\/\/b\/private\/B\//);
  });

  it("renews the ID token from the refresh token", async () => {
    const { aws, calls, advance } = await signedIn();
    advance(3600_000);
    await aws.keysFor("s3://b/private/A/");
    expect(calls.filter((c) => String(c.init?.body).includes("grant_type=refresh_token")).length).toBe(1);
  });

  it("waits for a sign-in once the refresh token is refused", async () => {
    const { aws, advance } = await signedIn({ refresh: "invalid_grant" });
    advance(3600_000);
    await expect(aws.keysFor("s3://b/private/A/")).rejects.toMatchObject({ name: "AwsSignInNeeded" });
    expect(aws.state()).toBe("expired");
    expect(aws.email()).toBe("a@example.org");
  });

  it("lists the invited folders", async () => {
    const { aws } = await signedIn({ folders: ["s3://b/private/A/", "s3://b/private/C/"] });
    expect(await aws.listFolders()).toEqual(["s3://b/private/A/", "s3://b/private/C/"]);
    expect(aws.folders()).toEqual(["s3://b/private/A/", "s3://b/private/C/"]);
  });
});

describe("signing for the service worker", () => {
  it("signs an object with its folder's keys, and a listing with its prefix's", async () => {
    const { aws, calls } = await signedIn();
    const object = new URL(await aws.signedUrl("b", "private/A/x y.zarr/zarr.json"));
    expect(object.host).toBe("b.s3.eu-north-1.amazonaws.com");
    expect(object.pathname).toBe("/private/A/x%20y.zarr/zarr.json");
    expect(object.searchParams.get("X-Amz-Credential")).toMatch(/^ASIA1\//);
    const asked = new URL(await aws.signedUrl("b", "private/A/x y.zarr/zarr.json", "", false, "HEAD"));
    expect(asked.searchParams.get("X-Amz-Signature")).not.toBe(object.searchParams.get("X-Amz-Signature"));
    const listing = new URL(await aws.signedUrl("b", "", "list-type=2&prefix=private%2FA%2Fx%2F&delimiter=%2F"));
    expect(listing.searchParams.get("prefix")).toBe("private/A/x/");
    expect(listing.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(calls.filter((c) => c.url.endsWith("/keys")).length).toBe(1);
    await expect(aws.signedUrl("b", "private/B/x")).rejects.toThrow(/not invited/);
  });
});

describe("signing out", () => {
  it("forgets the sign-in and revokes the refresh token", async () => {
    const { aws, calls, store } = await signedIn();
    await aws.signOut();
    expect(store.has(SESSION_KEY)).toBe(false);
    expect(aws.state()).toBe("signed-out");
    const revoke = calls.find((c) => c.url.endsWith("/oauth2/revoke"))!;
    expect(new URLSearchParams(String(revoke.init?.body)).get("token")).toBe("refresh");
    await expect(aws.keysFor("s3://b/private/A/")).rejects.toMatchObject({ name: "AwsSignInNeeded" });
  });
});
