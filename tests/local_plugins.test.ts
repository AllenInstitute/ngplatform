/** Plugins from a URL: which URLs are taken, and the manifest read before anything runs. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalPlugins, pluginUrl, readManifestJson, type RememberedPlugin } from "../src/platform/local_plugins.js";

describe("plugins from a URL", () => {
  it("takes https URLs, and http only on this computer", () => {
    expect(pluginUrl("https://example.org/p/manifest.json").href).toBe("https://example.org/p/manifest.json");
    expect(pluginUrl("http://127.0.0.1:8000/plugin.js").host).toBe("127.0.0.1:8000");
    expect(pluginUrl("plugins/x/manifest.json", "https://a.org/app/").href).toBe("https://a.org/app/plugins/x/manifest.json");
    expect(() => pluginUrl("http://example.org/plugin.js")).toThrow(/https/);
    expect(() => pluginUrl("javascript:alert(1)")).toThrow(/https/);
    expect(() => pluginUrl("data:text/javascript,1")).toThrow(/https/);
  });

  it("checks the manifest it shows before the code runs", () => {
    const m = readManifestJson('{"id":"a.b","name":"B","version":"1.0.0","kind":"tool","main":"b.js"}');
    expect(m.main).toBe("b.js");
    expect(() => readManifestJson("<html>")).toThrow(/not JSON/);
    expect(() => readManifestJson('{"id":"a.b","name":"B","kind":"tool"}')).toThrow(/version/);
  });
});

const remembered = [
  { key: "a", name: "Counter", kind: "js", url: "https://a.org/counter/plugin.js" },
  { key: "b", name: "Ruler", kind: "js", url: "https://b.org/ruler.js" },
];
vi.mock("../src/core/idb.js", () => ({ idbRequest: () => Promise.resolve(remembered) }));

describe("plugins from a URL, on a later visit", () => {
  afterEach(() => vi.restoreAllMocks());

  /** The plugins as one page has them; `tab`: what the tab keeps between reloads. `ran`: the plugins whose code was asked for. */
  function page(tab: Map<string, string>, answer: (plugins: RememberedPlugin[]) => string[]) {
    const asked: string[][] = [];
    const ran: string[] = [];
    const plugins = new LocalPlugins(
      {
        host: {} as never,
        runPython: async () => {},
        forgetPython: () => {},
        log: () => {},
        askToRun: async (list) => (asked.push(list.map((p) => `${p.name} ${p.url}`)), answer(list)),
      },
      { getItem: (k) => tab.get(k) ?? null, setItem: (k, v) => void tab.set(k, v) },
    );
    vi.spyOn(plugins as unknown as { load(key: string): Promise<void> }, "load").mockImplementation(async (key) => void ran.push(key));
    return { plugins, asked, ran };
  }

  it("are named with their addresses and asked about before any runs, once a visit", async () => {
    const tab = new Map<string, string>();
    const first = page(tab, () => ["a"]);
    await first.plugins.restore();
    expect(first.asked).toEqual([["Counter https://a.org/counter/plugin.js", "Ruler https://b.org/ruler.js"]]);
    expect(first.ran).toEqual(["a"]);
    // Reloaded in the same tab: the one agreed to runs, and only the other is asked about.
    const again = page(tab, () => []);
    await again.plugins.restore();
    expect(again.asked).toEqual([["Ruler https://b.org/ruler.js"]]);
    expect(again.ran).toEqual(["a"]);
    // Run from the panel: asked about there.
    const later = page(tab, (list) => (list.length === 1 && list[0].key === "b" ? ["b"] : []));
    await later.plugins.restore();
    later.ran.length = 0;
    await later.plugins.reload("b");
    await later.plugins.reload("b");
    expect(later.ran).toEqual(["b", "b"]);
    expect(later.asked).toHaveLength(1);
    // Another visit asks about both again.
    const next = page(new Map(), () => []);
    await next.plugins.restore();
    expect(next.asked[0]).toHaveLength(2);
    expect(next.ran).toEqual([]);
  });

  it("do not run without an answer", async () => {
    const { plugins, ran } = page(new Map(), () => []);
    await plugins.restore();
    await plugins.reload("a");
    expect(ran).toEqual([]);
  });
});
