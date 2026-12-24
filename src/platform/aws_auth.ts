/**
 * AWS sign-in for the whole browser: an invited person signs in to the
 * project's Amazon Cognito user pool (its own sign-in page, in a window:
 * authorisation code with PKCE), and the key service (tools/aws/) hands out
 * keys that read one invited folder each, for `s3+aws://` data
 * (src/engine/aws_s3.ts).  No AWS SDK: a few HTTPS requests.
 *
 * Kept in this tab until it is closed (src/sdk/visit_storage.ts), a reload
 * included: the email, the refresh token and the ID token
 * (docs/dev/security.md).  Keys are kept in memory only, one set per
 * invited folder, and asked for again after a reload.
 *
 * A sign-in window opens only from a click.  Data waiting for a sign-in
 * waits for the next one (Settings › Sign-in, or the button in
 * Neuroglancer's status line).
 */
import { AWS_SIGN_IN } from "../core/source_auth.js";
import type { AwsCredentials } from "../engine/aws_s3.js";
import { presign, signingTime } from "../engine/aws_sigv4.js";
import { listingUrl, parseListing } from "../engine/s3_listing.js";
import type { AuthProvider, AuthStatus, Disposer } from "../sdk/types.js";
import { visitStorage } from "../sdk/visit_storage.js";
import { RETURN_CHANNEL, RETURN_MESSAGE, RETURN_PAGE } from "./aws_return.js";

/** Where the sign-in is: none of it is secret. */
export interface AwsConfig {
  region: string;
  userPoolId: string;
  clientId: string;
  /** Cognito's sign-in domain: `https://<prefix>.auth.<region>.amazoncognito.com`. */
  cognitoDomain: string;
  /** The key service: `https://<id>.execute-api.<region>.amazonaws.com`. */
  keyServiceUrl: string;
}

export const CONFIG_FIELDS: { key: keyof AwsConfig; label: string; env: string }[] = [
  { key: "region", label: "Region", env: "VITE_AWS_REGION" },
  { key: "userPoolId", label: "User pool ID", env: "VITE_AWS_USER_POOL_ID" },
  { key: "clientId", label: "App client ID", env: "VITE_AWS_CLIENT_ID" },
  { key: "cognitoDomain", label: "Sign-in domain", env: "VITE_AWS_COGNITO_DOMAIN" },
  { key: "keyServiceUrl", label: "Key service", env: "VITE_AWS_KEY_SERVICE_URL" },
];

/** Where this tab keeps its sign-in, and this browser a configuration set here. */
export const SESSION_KEY = "ngplatform.aws.session";
export const CONFIG_KEY = "ngplatform.aws.config";
/** A token this close to expiry is renewed first. */
const MARGIN_MS = 60_000;
/** Keys this close to expiry are replaced before they are handed out. */
const KEYS_MARGIN_MS = 5 * 60_000;

interface Session {
  email: string;
  refreshToken?: string;
  idToken?: string;
  /** When the ID token expires (ms since the epoch). */
  idExpiresAt?: number;
}

export type AwsState = "unconfigured" | "signed-out" | "expired" | "signed-in";

/** Thrown while there is no good sign-in: the data waits for one. */
export class AwsSignInNeeded extends Error {
  constructor(readonly state: AwsState) {
    super(state === "expired" ? "The AWS sign-in has expired." : "Not signed in to AWS.");
    this.name = "AwsSignInNeeded";
  }
}

/** What the AWS sign-in needs from the browser; tests give fakes. */
export interface AwsEnvironment {
  /** Where the sign-in is kept: this visit's storage (the tab's). */
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  /** Where a configuration set here is kept: the browser's localStorage. */
  settings: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  fetch: typeof fetch;
  now(): number;
  /** This page's origin, and the address Cognito returns to. */
  origin: string;
  returnUrl: string;
  /** Opens a window (from a click), at a blank page until the sign-in address is known. */
  openWindow(): { navigate(url: string): void; source: unknown } | null;
  /** Messages posted to this page, and to the returning page's channel. */
  onMessage(listener: (event: { origin: string; source: unknown; data: unknown }) => void): Disposer;
  onStorage(listener: (key: string | null) => void): Disposer;
  randomBytes(n: number): Uint8Array;
}

export function browserAwsEnvironment(): AwsEnvironment {
  return {
    storage: visitStorage(),
    settings: localStorage,
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    origin: location.origin,
    returnUrl: new URL(RETURN_PAGE, location.href).href.replace(/[?#].*$/, ""),
    openWindow: () => {
      const win = window.open("about:blank", "ngplatform-aws-sign-in", "popup,width=480,height=640");
      if (win === null) return null;
      return { navigate: (url) => void (win.location.href = url), source: win };
    },
    onMessage: (listener) => {
      const handle = (e: MessageEvent) => listener({ origin: e.origin, source: e.source, data: e.data });
      const channel = new BroadcastChannel(RETURN_CHANNEL);
      const fromChannel = (e: MessageEvent) => listener({ origin: location.origin, source: undefined, data: e.data });
      window.addEventListener("message", handle);
      channel.addEventListener("message", fromChannel);
      return () => {
        window.removeEventListener("message", handle);
        channel.close();
      };
    },
    onStorage: (listener) => {
      const handle = (e: StorageEvent) => listener(e.key);
      window.addEventListener("storage", handle);
      return () => window.removeEventListener("storage", handle);
    },
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
  };
}

export function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The claims of a JWT (not checked: it came straight from Cognito over HTTPS). */
export function jwtClaims(token: string): Record<string, unknown> {
  const part = token.split(".")[1] ?? "";
  const padded = part.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((part.length + 3) % 4);
  const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** The longest of `folders` (`s3://bucket/folder/`) that holds `url`. */
export function coveringFolder(folders: Iterable<string>, url: string): string | undefined {
  let best: string | undefined;
  for (const f of folders) if (url.startsWith(f) && (best === undefined || f.length > best.length)) best = f;
  return best;
}

/** One level of an S3 folder: its sub-folders and files (full `s3://` addresses). */
export interface FolderListing {
  folders: string[];
  files: string[];
  /** More entries than were read. */
  truncated: boolean;
}

/** `s3://bucket/path` → its bucket and path. */
function splitS3(url: string): { bucket: string; path: string } {
  const m = url.match(/^s3:\/\/([^/]+)\/?(.*)$/);
  if (m === null) throw new Error(`Not an S3 address: ${url}`);
  return { bucket: m[1], path: m[2] };
}

export class AwsSignIn {
  private listeners = new Set<() => void>();
  private neededListeners = new Set<() => void>();
  private waiters = new Set<() => void>();
  /** Keys per invited folder (memory only). */
  private keys = new Map<string, AwsCredentials>();
  /** Requests for keys under way, by address asked. */
  private asking = new Map<string, Promise<AwsCredentials>>();
  private renewing: Promise<string> | undefined;
  private invited: { email: string; folders: string[] } | undefined;
  private pending: { resolve: (code: string) => void; reject: (e: Error) => void; state: string; source: unknown } | undefined;

  constructor(
    private readonly env: AwsEnvironment,
    /** The configuration built in (VITE_AWS_*), used unless one is set in this browser. */
    readonly builtIn: Partial<AwsConfig> = {},
  ) {
    env.onStorage((key) => {
      // Another tab changed the configuration (each tab has its own sign-in).
      if (key === null || key === CONFIG_KEY) this.changed();
    });
    env.onMessage((event) => this.onReturn(event));
  }

  // ------------------------------------------------------- configuration

  configSetting(): Partial<AwsConfig> {
    try {
      return JSON.parse(this.env.settings.getItem(CONFIG_KEY) ?? "{}") ?? {};
    } catch {
      return {};
    }
  }

  config(): AwsConfig | undefined {
    const set = this.configSetting();
    const merged = Object.fromEntries(CONFIG_FIELDS.map(({ key }) => [key, (set[key] ?? this.builtIn[key] ?? "").trim()])) as unknown as AwsConfig;
    return CONFIG_FIELDS.every(({ key }) => merged[key] !== "") ? { ...merged, cognitoDomain: merged.cognitoDomain.replace(/\/+$/, ""), keyServiceUrl: merged.keyServiceUrl.replace(/\/+$/, "") } : undefined;
  }

  /** Sets this browser's configuration (empty fields go back to the built-in ones); signs out of the old one. */
  async setConfig(config: Partial<AwsConfig>): Promise<void> {
    const kept = Object.fromEntries(Object.entries(config).filter(([, v]) => typeof v === "string" && v.trim() !== ""));
    await this.signOut();
    if (Object.keys(kept).length === 0) this.env.settings.removeItem(CONFIG_KEY);
    else this.env.settings.setItem(CONFIG_KEY, JSON.stringify(kept));
    this.changed();
  }

  // ------------------------------------------------------------- state

  private session(): Session | undefined {
    try {
      const s = JSON.parse(this.env.storage.getItem(SESSION_KEY) ?? "null");
      return s && typeof s.email === "string" ? s : undefined;
    } catch {
      return undefined;
    }
  }

  private keep(session: Session | undefined): void {
    if (session === undefined) this.env.storage.removeItem(SESSION_KEY);
    else this.env.storage.setItem(SESSION_KEY, JSON.stringify(session));
    this.changed();
  }

  configured(): boolean {
    return this.config() !== undefined;
  }

  email(): string | undefined {
    return this.session()?.email;
  }

  state(): AwsState {
    if (this.config() === undefined) return "unconfigured";
    const s = this.session();
    if (s === undefined) return "signed-out";
    return s.refreshToken === undefined ? "expired" : "signed-in";
  }

  /** The folders this person is invited to, as the key service last said (none before it is asked). */
  folders(): string[] {
    return this.invited?.email === this.email() ? (this.invited?.folders ?? []) : [];
  }

  // ---------------------------------------------------------- signing in

  /**
   * Signs in through Cognito's page in a window.  Call it from a click: the
   * window opens before anything is awaited, so the browser allows it.
   * Resolves with the email signed in.
   */
  signIn(): Promise<string> {
    const config = this.config();
    if (config === undefined) return Promise.reject(new Error("Set up the AWS sign-in first (Settings → Sign-in → AWS sign-in setup)."));
    const win = this.env.openWindow();
    if (win === null) return Promise.reject(new Error("The sign-in window was blocked: allow pop-ups for this site and try again."));
    this.pending?.reject(new Error("Another sign-in was started."));
    const verifier = base64url(this.env.randomBytes(32));
    const state = base64url(this.env.randomBytes(16));
    const code = new Promise<string>((resolve, reject) => {
      this.pending = { resolve, reject, state, source: win.source };
    });
    // Nothing watches the window for closing: once it has been on Cognito's
    // pages it may read as closed while still open.  A new sign-in replaces
    // this one.
    return (async () => {
      try {
        const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
        const authorize = new URL(`${config.cognitoDomain}/oauth2/authorize`);
        for (const [k, v] of Object.entries({
          response_type: "code",
          client_id: config.clientId,
          redirect_uri: this.env.returnUrl,
          scope: "openid email",
          state,
          code_challenge: challenge,
          code_challenge_method: "S256",
        }))
          authorize.searchParams.set(k, v);
        win.navigate(authorize.href);
        const answer = await this.token(config, { grant_type: "authorization_code", code: await code, redirect_uri: this.env.returnUrl, code_verifier: verifier });
        const email = String(jwtClaims(answer.id_token).email ?? "").toLowerCase();
        this.forgetKeys();
        this.invited = undefined;
        this.keep({ email, refreshToken: answer.refresh_token, idToken: answer.id_token, idExpiresAt: this.env.now() + Number(answer.expires_in ?? 3600) * 1000 });
        void this.listFolders().catch(() => {});
        return email;
      } finally {
        if (this.pending?.state === state) this.pending = undefined;
      }
    })();
  }

  private onReturn(event: { origin: string; source: unknown; data: unknown }): void {
    const data = event.data as { type?: string; code?: string; state?: string; error?: string; error_description?: string } | null;
    if (event.origin !== this.env.origin || data?.type !== RETURN_MESSAGE || this.pending === undefined) return;
    if (data.state !== this.pending.state) return;
    if (typeof data.code === "string") this.pending.resolve(data.code);
    else this.pending.reject(new Error(data.error_description ?? data.error ?? "Cognito answered without a code."));
  }

  private async token(config: AwsConfig, form: Record<string, string>): Promise<{ id_token: string; refresh_token?: string; expires_in?: number }> {
    const r = await this.env.fetch(`${config.cognitoDomain}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...form, client_id: config.clientId }).toString(),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || typeof body.id_token !== "string") {
      const error = new Error(`Cognito refused: ${body.error_description ?? body.error ?? r.status}`);
      (error as Error & { status?: number; code?: string }).status = r.status;
      (error as Error & { code?: string }).code = body.error;
      throw error;
    }
    return body;
  }

  /** A good ID token, renewed from the refresh token when it is close to expiry. */
  async idToken(force = false): Promise<string> {
    const config = this.config();
    const s = this.session();
    if (config === undefined || s === undefined || s.refreshToken === undefined) throw new AwsSignInNeeded(this.state());
    if (!force && s.idToken !== undefined && (s.idExpiresAt ?? 0) - MARGIN_MS > this.env.now()) return s.idToken;
    return (this.renewing ??= (async () => {
      try {
        const answer = await this.token(config, { grant_type: "refresh_token", refresh_token: s.refreshToken! });
        const now = this.session();
        if (now === undefined || now.refreshToken !== s.refreshToken) throw new AwsSignInNeeded(this.state());
        this.keep({ ...now, idToken: answer.id_token, idExpiresAt: this.env.now() + Number(answer.expires_in ?? 3600) * 1000 });
        return answer.id_token;
      } catch (error) {
        // A refused refresh token (expired, revoked): signed in no more.
        if ((error as { code?: string }).code === "invalid_grant") {
          this.forgetKeys();
          this.keep({ email: s.email });
          throw new AwsSignInNeeded("expired");
        }
        throw error;
      } finally {
        this.renewing = undefined;
      }
    })());
  }

  /** Signs out: forgets the tokens and keys here and revokes the refresh token with Cognito. */
  async signOut(): Promise<void> {
    const config = this.config();
    const s = this.session();
    this.forgetKeys();
    this.invited = undefined;
    if (s === undefined) return;
    this.keep(undefined);
    if (config !== undefined && s.refreshToken !== undefined) {
      await this.env
        .fetch(`${config.cognitoDomain}/oauth2/revoke`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: s.refreshToken, client_id: config.clientId }).toString(),
        })
        .catch(() => {});
    }
  }

  // --------------------------------------------------------- key service

  private async keyService(path: string, init: RequestInit = {}): Promise<Response> {
    const config = this.config();
    if (config === undefined) throw new AwsSignInNeeded("unconfigured");
    for (let attempt = 0; ; attempt++) {
      const token = await this.idToken(attempt > 0);
      const r = await this.env.fetch(`${config.keyServiceUrl}${path}`, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } });
      if (r.status !== 401 || attempt > 0) return r;
    }
  }

  /** Asks the key service which folders this person is invited to. */
  async listFolders(): Promise<string[]> {
    const r = await this.keyService("/folders");
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`The key service refused: ${body.error ?? r.status}`);
    this.invited = { email: String(body.email ?? this.email()), folders: Array.isArray(body.folders) ? body.folders.map(String) : [] };
    this.changed();
    return this.invited.folders;
  }

  /**
   * Keys for the invited folder holding `url` (`s3://bucket/path/`): the ones
   * kept, unless they are `refused` or close to expiry, else new ones.
   * Throws AwsSignInNeeded with no good sign-in, and an error naming the
   * folder when this person is not invited to it.
   */
  async keysFor(url: string, _signal?: AbortSignal, refused?: AwsCredentials): Promise<AwsCredentials> {
    const folder = coveringFolder(this.keys.keys(), url);
    const kept = folder === undefined ? undefined : this.keys.get(folder);
    if (kept !== undefined) {
      const bad = refused !== undefined && refused.accessKeyId === kept.accessKeyId;
      if (!bad && kept.expiration - KEYS_MARGIN_MS > this.env.now()) return kept;
      this.keys.delete(kept.folder);
    }
    let asking = this.asking.get(url);
    if (asking === undefined) {
      asking = this.askKeys(url).finally(() => this.asking.delete(url));
      this.asking.set(url, asking);
    }
    return asking;
  }

  private async askKeys(url: string): Promise<AwsCredentials> {
    const r = await this.keyService("/keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(splitS3(url)) });
    const body = await r.json().catch(() => ({}));
    if (r.status === 403) throw new Error(`${this.email() ?? "This AWS account"} is not invited to read ${url} (ask the data's owner for an invitation to its folder).`);
    if (!r.ok) throw new Error(`The AWS key service refused (${r.status}): ${body.error ?? ""}`);
    const keys: AwsCredentials = {
      accessKeyId: body.accessKeyId,
      secretAccessKey: body.secretAccessKey,
      sessionToken: body.sessionToken,
      region: body.region,
      folder: body.folder,
      expiration: Date.parse(body.expiration),
      email: this.email(),
    };
    this.keys.set(keys.folder, keys);
    return keys;
  }

  /**
   * A signed URL for one S3 request, good for `method` only (`key` in
   * `bucket`, with `query` as sent: a listing's), with the keys of the invited folder holding it; `renew`
   * replaces keys S3 called expired.  For the service worker's
   * `<app>/s3-aws/` route (src/sw.ts).
   */
  async signedUrl(bucket: string, key: string, query = "", renew = false, method: "GET" | "HEAD" = "GET"): Promise<string> {
    const params = new URLSearchParams(query);
    const path = key === "" && params.has("prefix") ? params.get("prefix")! : key.replace(/[^/]*$/, "");
    const folder = `s3://${bucket}/${path}`;
    let keys = await this.keysFor(folder);
    if (renew) keys = await this.keysFor(folder, undefined, { ...keys, refused: "expired" });
    const host = bucket.includes(".") ? `https://s3.${keys.region}.amazonaws.com/${bucket}/` : `https://${bucket}.s3.${keys.region}.amazonaws.com/`;
    const encoded = key.split("/").map(encodeURIComponent).join("/");
    return presign(`${host}${encoded}${query === "" ? "" : `?${query}`}`, keys, { time: signingTime(this.env.now()), method });
  }

  /**
   * One level of an invited folder (`s3://bucket/folder/`), read with its
   * keys: at most `limit` entries.
   */
  async list(url: string, limit = 2000): Promise<FolderListing> {
    const folder = url.endsWith("/") ? url : `${url}/`;
    const keys = await this.keysFor(folder);
    const { bucket, path } = splitS3(folder);
    const host = bucket.includes(".") ? `https://s3.${keys.region}.amazonaws.com/${bucket}/` : `https://${bucket}.s3.${keys.region}.amazonaws.com/`;
    const out: FolderListing = { folders: [], files: [], truncated: false };
    let token: string | undefined;
    do {
      const r = await this.env.fetch(await presign(listingUrl(host, path, token), keys, { time: this.env.now() }));
      if (!r.ok) throw new Error(`S3 refused to list ${folder} (${r.status}).`);
      const page = parseListing(await r.text());
      out.folders.push(...page.prefixes.map((p) => `s3://${bucket}/${p}`));
      out.files.push(...page.keys.filter((k) => k !== path).map((k) => `s3://${bucket}/${k}`));
      token = page.next;
    } while (token !== undefined && out.folders.length + out.files.length < limit);
    out.truncated = token !== undefined;
    return out;
  }

  private forgetKeys(): void {
    this.keys.clear();
  }

  /** Resolves at the next good sign-in (rejects if `signal` aborts). */
  waitForSignIn(signal?: AbortSignal): Promise<void> {
    if (this.state() === "signed-in") return Promise.resolve();
    if (signal?.aborted) return Promise.reject(signal.reason);
    for (const listener of [...this.neededListeners]) listener();
    return new Promise((resolve, reject) => {
      const check = () => {
        if (this.state() !== "signed-in") return;
        this.waiters.delete(check);
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        this.waiters.delete(check);
        reject(signal!.reason);
      };
      this.waiters.add(check);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  // ----------------------------------------------------------- listeners

  onChanged(listener: () => void): Disposer {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Called when data waits for a sign-in. */
  onNeeded(listener: () => void): Disposer {
    this.neededListeners.add(listener);
    return () => this.neededListeners.delete(listener);
  }

  private changed(): void {
    for (const waiter of [...this.waiters]) waiter();
    for (const listener of [...this.listeners]) listener();
  }
}

/**
 * Answers the service worker's `aws-sign` (src/sw.ts) from this page: a
 * signed URL, 401 while signed out or expired, 403 for a folder this person
 * is not invited to.
 */
export function serveServiceWorker(aws: AwsSignIn): void {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => {
    const data = e.data as { type?: string; bucket?: string; key?: string; query?: string; method?: string; renew?: boolean } | null;
    const port = e.ports[0];
    if (data?.type !== "aws-sign" || port === undefined || typeof data.bucket !== "string") return;
    aws.signedUrl(data.bucket, data.key ?? "", data.query ?? "", data.renew === true, data.method === "HEAD" ? "HEAD" : "GET").then(
      (url) => port.postMessage({ url }),
      (error: Error) => port.postMessage({ status: error.name === "AwsSignInNeeded" ? 401 : 403, message: error.message }),
    );
  });
}

/** The configuration built into this site (VITE_AWS_*). */
export function builtInAwsConfig(): Partial<AwsConfig> {
  const env = import.meta.env;
  return {
    region: env.VITE_AWS_REGION,
    userPoolId: env.VITE_AWS_USER_POOL_ID,
    clientId: env.VITE_AWS_CLIENT_ID,
    cognitoDomain: env.VITE_AWS_COGNITO_DOMAIN,
    keyServiceUrl: env.VITE_AWS_KEY_SERVICE_URL,
  };
}

/** The sign-in's status as Settings › Sign-in shows it. */
export function awsStatus(aws: AwsSignIn): AuthStatus {
  const user = aws.email();
  switch (aws.state()) {
    case "unconfigured":
      return { state: "unconfigured", detail: "Needs this site's AWS sign-in settings: set them under AWS sign-in setup below." };
    case "signed-out":
      return { state: "signed-out" };
    case "expired":
      return { state: "expired", user, detail: "The sign-in has expired: sign in again to renew it." };
    default: {
      const folders = aws.folders();
      return { state: "signed-in", user, detail: folders.length === 0 ? "no invited folders yet" : `invited to ${folders.join(", ")}` };
    }
  }
}

/** The AWS sign-in as a provider for Settings › Sign-in. */
export function awsProvider(aws: AwsSignIn): AuthProvider {
  return {
    id: "aws",
    title: "AWS",
    description: "Sign-in for private S3 folders you are invited to (s3+aws://), read-only.",
    sourceSignIns: () => [AWS_SIGN_IN],
    services: async () => [
      {
        id: "aws",
        title: aws.email() ?? "AWS",
        detail: "S3 folders you are invited to (s3+aws://), read-only.",
        status: async () => awsStatus(aws),
        signIn: async () => void (await aws.signIn()),
        signOut: () => aws.signOut(),
      },
    ],
  };
}
