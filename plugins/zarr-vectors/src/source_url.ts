/**
 * @license
 * Copyright 2026 Google Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * The store URL inside a layer source such as
 * `https://…/s.zarrvectors/|zarr-vectors:` or `zarr-vectors://…`, as a URL
 * `fetch` can read, or undefined when the source is not a store.  `s3://`
 * is S3's public address; `s3+aws://` is the app's own signed-in route
 * under `base` (`s3-aws/`: ngplatform's service worker signs it with the
 * AWS sign-in).  Imports nothing, so a main-thread tool can use it without
 * the reader.
 */
export function storeUrlOfSource(source: string, base: string = appBase()): string | undefined {
  let url = source.trim();
  if (url.startsWith("zarr-vectors://")) url = url.slice("zarr-vectors://".length);
  else if (url.includes("|zarr-vectors:")) url = url.split("|zarr-vectors:")[0];
  else if (!/\.zarrvectors\/?$/.test(url)) return undefined;
  if (url.includes("|")) return undefined;
  const gs = url.match(/^gs:\/\/([^/]+)\/(.*)$/);
  if (gs) url = `https://storage.googleapis.com/${gs[1]}/${gs[2]}`;
  const s3 = url.match(/^s3(\+aws)?:\/\/([^/]+)\/(.*)$/);
  if (s3) url = s3[1] ? `${base}s3-aws/${s3[2]}/${s3[3]}` : `https://${s3[2]}.s3.amazonaws.com/${s3[3]}`;
  if (!/^https?:\/\//.test(url)) return undefined;
  return url.endsWith("/") ? url : url + "/";
}

/** The page's folder (where the app's routes are), or "/" outside a page. */
function appBase(): string {
  const href = (globalThis as { location?: { href?: string } }).location?.href;
  return href === undefined ? "/" : new URL(".", href).href;
}
