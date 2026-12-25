/** The page's fetch: descriptions as the files show them to be, everything else as it is (src/platform/described.ts). */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { Described, descriptionAt } from "../src/platform/described.js";
import type { Choices } from "../src/sdk/choices.js";

const CASES = JSON.parse(gunzipSync(readFileSync(new URL("../runner/tests/data/bad_data.json.gz", import.meta.url))).toString()) as Record<string, { files: Record<string, string> }>;

/** A server with one image at each address, by its name in the set. */
function server(choices?: Choices) {
  const asked: string[] = [];
  const plain = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    asked.push(url.pathname);
    const [, name, ...path] = decodeURIComponent(url.pathname).split("/");
    const text = CASES[name]?.files[path.join("/")];
    const bytes = text === undefined ? undefined : new Uint8Array(Buffer.from(text, "base64"));
    if (bytes === undefined) return new Response(null, { status: 404 });
    return new Response(init?.method === "HEAD" ? null : bytes, { headers: { "Content-Length": String(bytes.length) } });
  }) as typeof fetch;
  const found: string[] = [];
  const page = new Described(plain, { choicesFor: () => choices, found: (base, seen) => found.push(`${base} ${seen.problems.map((p) => p.code)}`) });
  const at = (name: string, path: string) => `https://${encodeURIComponent(name).toLowerCase().replace(/[^a-z0-9]/g, "")}.test/${encodeURIComponent(name)}/${path}`;
  return { page, asked, found, at };
}

describe("the page's fetch", () => {
  it("knows a description by its address, Cloud Storage's too", () => {
    expect(descriptionAt("https://a.test/x.zarr/0/zarr.json?sig=1")).toEqual({ base: "https://a.test/x.zarr/0/", name: "zarr.json" });
    expect(descriptionAt("https://storage.googleapis.com/storage/v1/b/bucket/o/a%2Fb.zarr%2F.zattrs?alt=media")).toEqual({ base: "https://storage.googleapis.com/bucket/a/b.zarr/", name: ".zattrs" });
    for (const other of ["https://a.test/x.zarr/0/c/0/0", "blob:https://a.test/zarr.json", "https://a.test/virtual/ngp/x/zarr.json", "https://a.test/myinfo"]) expect(descriptionAt(other)).toBeUndefined();
  });

  it("gives a corrected description, from the address asked for, and says once what was found", async () => {
    const { page, found, at } = server();
    const url = at("type said uint8, is uint16", "0/zarr.json");
    // As Neuroglancer asks: the image first, then its level.
    const top = await page.fetch(at("type said uint8, is uint16", "zarr.json"));
    expect((await top.json()).node_type).toBe("group");
    const level = await page.fetch(url);
    expect(level.ok).toBe(true);
    expect(level.url).toBe(url);
    expect((await level.json()).data_type).toBe("uint16");
    expect(found).toEqual([`${at("type said uint8, is uint16", "")} type-wrong`]);
  });

  it("leaves a store of points, lines or surfaces as it is, finds nothing wrong with it, and looks no further into it", async () => {
    const group = { zarr_format: 3, node_type: "group", attributes: { zarr_vectors: { version: "0.9" }, multiscales: [{ datasets: [{ path: "0" }], metadata: { format: "zarr_vectors" } }] } };
    const level = { zarr_format: 3, node_type: "group", attributes: { zarr_vectors_level: {} } };
    const asked: string[] = [];
    const plain = (async (input: string | URL | Request) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      asked.push(path);
      const value = { "/t.zv/zarr.json": group, "/t.zv/0/zarr.json": level }[path];
      return value === undefined ? new Response(null, { status: 404 }) : Response.json(value);
    }) as typeof fetch;
    const wrong: unknown[] = [];
    const page = new Described(plain, { choicesFor: () => undefined, found: (_, seen) => wrong.push(...seen.problems) });
    expect(await (await page.fetch("https://vectors.test/t.zv/zarr.json")).json()).toEqual(group);
    const before = asked.length;
    expect(await (await page.fetch("https://vectors.test/t.zv/0/zarr.json")).json()).toEqual(level);
    expect(asked.slice(before)).toEqual(["/t.zv/0/zarr.json"]);
    expect(wrong).toEqual([]);
  });

  it("describes numbers the views cannot draw as a type they can, and how they are stored", async () => {
    const { page, found, at } = server();
    const read = async (name: string, path: string) => {
      const answer = await page.fetch(at(name, path));
      return answer.ok ? await answer.json() : answer.status;
    };
    await read("type float64", "zarr.json");
    expect(await read("type float64", "0/zarr.json")).toMatchObject({ data_type: "float32", attributes: { ngplatform_stored_as: "float64" } });
    // (One of the second version beside it would be a second image.)
    expect(await read("type float64", "0/.zattrs")).toBe(404);
    await read("type int64, labels", "zarr.json");
    expect((await read("type int64, labels", "0/zarr.json")).data_type).toBe("uint64");
    await read("v2 type int64, high byte first", ".zattrs");
    expect((await read("v2 type int64, high byte first", "0/.zarray")).dtype).toBe(">i4");
    expect(await read("v2 type int64, high byte first", "0/.zattrs")).toEqual({ ngplatform_stored_as: "int64" });
    await read("n5 type float64", "attributes.json");
    expect((await read("n5 type float64", "s0/attributes.json")).dataType).toBe("float32");
    expect(found.map((f) => f.split(" ").pop())).toEqual(Array(4).fill("type-converted"));
  });

  it("hides the older of two descriptions, and passes on what is not there", async () => {
    const { page, at } = server();
    expect((await page.fetch(at("good", ".zattrs"))).status).toBe(404);
    expect((await page.fetch(at("nothing here", "zarr.json"))).status).toBe(404);
  });

  it("leaves other requests alone: parts of files, other methods, chunks", async () => {
    const { page, asked, found, at } = server();
    await page.fetch(at("type said uint8, is uint16", "zarr.json"), { headers: { Range: "bytes=0-9" } });
    await page.fetch(at("type said uint8, is uint16", "zarr.json"), { method: "HEAD" });
    await page.fetch(at("type said uint8, is uint16", "0/c/0/0/0"));
    expect([asked.length, found]).toEqual([3, []]);
  });

  it("gives it as it is written when that was chosen", async () => {
    const { page, at } = server({ asDescribed: true });
    await page.fetch(at("type said uint8, is uint16", "zarr.json"));
    expect((await (await page.fetch(at("type said uint8, is uint16", "0/zarr.json"))).json()).data_type).toBe("uint8");
  });
});
