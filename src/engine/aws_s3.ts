/**
 * Private S3 read with the AWS sign-in of Settings › Sign-in:
 * `s3+aws://bucket/path`, as Neuroglancer reads `s3://bucket/path` but with
 * each request signed in its query string (./aws_sigv4.ts) by keys for the
 * invited folder that holds it.  Registered here, on the main thread and in
 * the chunk workers (./workers/chunk_worker.ts), as `gs+google://` is
 * (./google_gcs.ts); the keys come from the credentials provider
 * ./aws_credentials.ts registers on the main thread, which the workers ask
 * for by its key, with the store's bucket and folder.
 *
 * Keys last at most an hour.  Shortly before they expire, or when S3 says
 * they have (`ExpiredToken` and its kind), the fetch asks for new ones and
 * tries again.  Any other refusal is final; Neuroglancer takes a 403 as a
 * missing object, as it does for public S3.  Messages never carry a signed
 * URL, since it holds the keys.
 */
import type { CredentialsProvider, CredentialsWithGeneration } from "neuroglancer/unstable/credentials_provider/index.js";
import type { BaseKvStoreProvider } from "neuroglancer/unstable/kvstore/context.js";
import { frontendBackendIsomorphicKvStoreProviderRegistry, type SharedKvStoreContextBase } from "neuroglancer/unstable/kvstore/register.js";
import { S3KvStoreBase } from "neuroglancer/unstable/kvstore/s3/common.js";
import type { DriverListOptions, ListResponse } from "neuroglancer/unstable/kvstore/index.js";
import { type FetchOk, fetchOk, HttpError } from "neuroglancer/unstable/util/http_request.js";
import { type AwsKeys, presign, signingTime, unsigned } from "./aws_sigv4.js";
import { folderOf } from "./google_gcs.js";
import { listingUrl, parseListing } from "./s3_listing.js";

export const AWS_SCHEME = "s3+aws";
/** The key the credentials provider is registered under. */
export const AWS_CREDENTIALS_KEY = "ngplatform_aws";
/** How long a worker uses an answer before asking again (a sign-out or sign-in may have happened). */
export const RECHECK_MS = 15_000;
/** Keys this close to expiring are renewed before the next request. */
export const RENEW_BEFORE_MS = 5 * 60_000;

/** What a store asks the credentials for: its bucket and folder (`path/`, "" for the bucket's top). */
export interface AwsCredentialsParameters {
  bucket: string;
  path?: string;
}

export interface AwsCredentials extends AwsKeys {
  /** The invited folder these keys read (`s3://bucket/folder/`). */
  folder: string;
  /** When the keys expire (ms since the epoch). */
  expiration: number;
  /** The signed-in account, for messages. */
  email?: string;
  /** After this (ms since the epoch), ask again before the next request. */
  checkAfter?: number;
  /** Set on credentials handed back as invalid: why. */
  refused?: "expired" | "stale";
}

/** S3's error codes that mean "these keys, or this signature's time, are no longer good": new keys may read it. */
const RENEWABLE = new Set(["ExpiredToken", "InvalidToken", "TokenRefreshRequired", "RequestExpired", "InvalidAccessKeyId"]);
const MAX_ATTEMPTS = 3;

/** The code in an S3 error answer (`<Code>ExpiredToken</Code>`), if it has one. */
export async function s3ErrorCode(response: Response | undefined): Promise<string | undefined> {
  if (response === undefined) return undefined;
  try {
    return (await response.clone().text()).match(/<Code>([^<]+)<\/Code>/)?.[1];
  } catch {
    return undefined;
  }
}

/** `url` at the bucket's own region (`<bucket>.s3.amazonaws.com` → `<bucket>.s3.<region>.amazonaws.com`). */
export function regional(url: string, region: string): string {
  const u = new URL(url);
  u.host = u.host.replace(/(^|\.)s3\.amazonaws\.com$/, `$1s3.${region}.amazonaws.com`);
  return u.toString();
}

/** A fetch that signs each request with the keys of its invited folder, renewing them as they expire. */
export function fetchWithAws(provider: CredentialsProvider<AwsCredentials>, now: () => number = Date.now): FetchOk {
  return async (input, init = {}) => {
    const plain = typeof input === "string" ? input : input.url;
    let invalid: CredentialsWithGeneration<AwsCredentials> | undefined;
    for (let attempt = 0; ; ) {
      init.signal?.throwIfAborted();
      const options = { signal: init.signal ?? undefined, progressListener: init.progressListener };
      let credentials = await provider.get(invalid, options);
      const c = credentials.credentials;
      if (invalid === undefined && ((c.checkAfter ?? Infinity) < now() || c.expiration - now() < RENEW_BEFORE_MS)) {
        credentials = await provider.get({ generation: credentials.generation, credentials: { ...c, refused: "stale" } }, options);
      }
      const keys = credentials.credentials;
      // A signature is for one method: Neuroglancer asks with HEAD whether an object is there.
      const url = await presign(regional(plain, keys.region), keys, { time: signingTime(now()), method: init.method });
      try {
        return await fetchOk(url, init);
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        const code = error.status === 400 || error.status === 403 ? await s3ErrorCode(error.response) : undefined;
        if (code !== undefined && RENEWABLE.has(code) && ++attempt < MAX_ATTEMPTS) {
          invalid = { generation: credentials.generation, credentials: { ...keys, refused: "expired" } };
          continue;
        }
        // The same error, without the keys in its URL.
        const clean = new HttpError(unsigned(error.url || url), error.status, error.statusText, error.response, { cause: error.cause });
        if (code !== undefined) clean.message += ` (S3: ${code})`;
        if (error.status === 403 && code === "AccessDenied") {
          clean.message += `  (The AWS sign-in${keys.email ? ` of ${keys.email}` : ""} reads ${keys.folder} only.)`;
        }
        throw clean;
      }
    }
  };
}

/** Where a bucket is read: virtual-hosted, or by path when its name has a dot (HTTPS cannot check a dotted host). */
export function bucketBaseUrl(bucket: string): { url: string; virtualHosted: boolean } {
  return bucket.includes(".")
    ? { url: `https://s3.amazonaws.com/${bucket}/`, virtualHosted: false }
    : { url: `https://${bucket}.s3.amazonaws.com/`, virtualHosted: true };
}

/** At most this many pages of a listing are read (1,000 entries each). */
const MAX_LIST_PAGES = 100;

/**
 * Neuroglancer's S3 store with a listing that works in workers too (no
 * DOMParser: ./s3_listing.ts) and reads every page of a long one.
 */
export class AwsS3KvStore extends S3KvStoreBase<SharedKvStoreContextBase> {
  /** This sign-in reads: nothing is ever written or deleted with it, whatever its keys allow. */
  async write(key: string): Promise<void> {
    throw new Error(`${this.getUrl(key)} cannot be written: the AWS sign-in is for reading only.`);
  }

  async delete(key: string): Promise<void> {
    throw new Error(`${this.getUrl(key)} cannot be deleted: the AWS sign-in is for reading only.`);
  }

  async list(prefix: string, options: DriverListOptions): Promise<ListResponse> {
    const directories: string[] = [];
    const entries: { key: string }[] = [];
    // A path-style base (a dotted bucket) lists at the bucket's own path.
    const m = this.baseUrl.match(/^(https:\/\/s3\.amazonaws\.com\/[^/]+\/)$/);
    const bucketUrl = m?.[1] ?? this.baseUrl;
    let token: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const response = await this.fetchOkImpl(listingUrl(bucketUrl, prefix, token), { signal: options.signal, progressListener: options.progressListener });
      const listing = parseListing(await response.text());
      directories.push(...listing.prefixes.map((p) => p.replace(/\/$/, "")));
      entries.push(...listing.keys.map((key) => ({ key })));
      token = listing.next;
      if (token === undefined) break;
    }
    return { directories, entries };
  }
}

function awsS3Provider(context: SharedKvStoreContextBase): BaseKvStoreProvider {
  return {
    scheme: AWS_SCHEME,
    description: "S3 (the AWS sign-in of Settings › Sign-in)",
    getKvStore(url) {
      const m = (url.suffix ?? "").match(/^\/\/([^/]+)(\/.*)?$/);
      if (m === null) throw new Error(`Invalid URL, expected \`${AWS_SCHEME}://<bucket>/<path>\``);
      const [, bucket, path] = m;
      const key = decodeURIComponent((path ?? "").substring(1));
      const parameters: AwsCredentialsParameters = { bucket, path: folderOf(key) };
      const credentials = context.credentialsManager.getCredentialsProvider<AwsCredentials>(AWS_CREDENTIALS_KEY, parameters);
      const base = bucketBaseUrl(bucket);
      return {
        store: new AwsS3KvStore(context, base.url, `${AWS_SCHEME}://${bucket}/`, base.virtualHosted, fetchWithAws(credentials)),
        path: key,
      };
    },
  };
}

frontendBackendIsomorphicKvStoreProviderRegistry.registerBaseKvStoreProvider(awsS3Provider);
