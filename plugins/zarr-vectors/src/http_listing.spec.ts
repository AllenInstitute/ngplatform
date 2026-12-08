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

import { describe, expect, it } from "vitest";
import { gcsListUrl, listHttpDirectories, parseDirectoryIndex, s3ListUrl } from "./http_listing.js";
import { vi } from "vitest";
import { storeUrlOfSource } from "./source_url.js";

describe("listing over HTTP", () => {
  it("reads the subdirectories of an HTML directory index", () => {
    // As Python's http.server writes one.
    const html = `<ul>
<li><a href="0_0_1/">0_0_1/</a></li>
<li><a href="-1_0_0/">-1_0_0/</a></li>
<li><a href="zarr.json">zarr.json</a></li>
<li><a href="../">../</a></li>
<li><a href="/elsewhere/">x</a></li>
<li><a href="http://host/a/">x</a></li>
<li><a href="sp%20ace/">sp ace/</a></li>
</ul>`;
    expect(parseDirectoryIndex(html)).toEqual(["0_0_1", "-1_0_0", "sp ace"]);
  });

  it("asks a Cloud Storage bucket for the prefixes under a path", () => {
    const l = gcsListUrl("https://storage.googleapis.com/bucket/a/b.zarrvectors/0/links/0/")!;
    expect(l.prefix).toBe("a/b.zarrvectors/0/links/0/");
    expect(l.url).toBe("https://storage.googleapis.com/storage/v1/b/bucket/o?prefix=a%2Fb.zarrvectors%2F0%2Flinks%2F0%2F&delimiter=%2F&fields=prefixes%2CnextPageToken");
    expect(gcsListUrl("https://storage.googleapis.com/bucket/x", "t")!.url).toContain("&pageToken=t");
    expect(gcsListUrl("http://localhost/x/")).toBeUndefined();
  });

  it("asks an S3 bucket, public or through the app's signed-in route, for the prefixes under a path", () => {
    expect(s3ListUrl("https://b.s3.amazonaws.com/a/s.zarrvectors/0/links/0/")).toEqual({
      url: "https://b.s3.amazonaws.com/?list-type=2&prefix=a%2Fs.zarrvectors%2F0%2Flinks%2F0%2F&delimiter=%2F",
      prefix: "a/s.zarrvectors/0/links/0/",
    });
    expect(s3ListUrl("https://app.example/ngp/s3-aws/b/private/A/s.zarrvectors/0/links/0", "t")?.url).toBe(
      "https://app.example/ngp/s3-aws/b/?list-type=2&prefix=private%2FA%2Fs.zarrvectors%2F0%2Flinks%2F0%2F&delimiter=%2F&continuation-token=t",
    );
    expect(s3ListUrl("https://b.s3.eu-north-1.amazonaws.com/p/")?.prefix).toBe("p/");
    expect(s3ListUrl("https://example.org/p/")).toBeUndefined();
  });

  it("reads every page of an S3 listing", async () => {
    const pages = [
      `<ListBucketResult><CommonPrefixes><Prefix>p/0_0_1/</Prefix></CommonPrefixes><NextContinuationToken>a&amp;b</NextContinuationToken></ListBucketResult>`,
      `<ListBucketResult><CommonPrefixes><Prefix>p/-1_0_0/</Prefix></CommonPrefixes></ListBucketResult>`,
    ];
    const fetch = vi.fn(async (url: string) => new Response(pages[new URL(url).searchParams.has("continuation-token") ? 1 : 0]));
    vi.stubGlobal("fetch", fetch);
    try {
      expect(await listHttpDirectories("https://b.s3.amazonaws.com/p/")).toEqual(["0_0_1", "-1_0_0"]);
      expect(new URL(fetch.mock.calls[1][0]).searchParams.get("continuation-token")).toBe("a&b");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("turns S3 sources into addresses fetch can read", () => {
    expect(storeUrlOfSource("s3://b/p/s.zarrvectors/|zarr-vectors:")).toBe("https://b.s3.amazonaws.com/p/s.zarrvectors/");
    expect(storeUrlOfSource("s3+aws://b/private/A/s.zarrvectors/|zarr-vectors:", "https://app.example/ngp/")).toBe("https://app.example/ngp/s3-aws/b/private/A/s.zarrvectors/");
  });
});
