import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { defineConfig, type Plugin } from "vite";
import { neuroglancerCheck } from "./scripts/neuroglancer_pin.mjs";
import { contentSecurityPolicy } from "./src/platform/csp.js";
import type { BuildInfo } from "./src/platform/build_info.js";
import { RUNNER_API } from "./src/platform/runner_api.js";
import { type BuiltFile, shellFiles } from "./src/sw_parts.js";

// Neuroglancer is consumed as TypeScript source (see package.json), following
// its own examples/vite configuration.  Plugins live in plugins/, one folder
// each, and import the platform as @ngplatform/sdk.
const sdk = fileURLToPath(new URL("./src/sdk/", import.meta.url));
// Neuroglancer's JPEG decoder is plain JavaScript, which its "./unstable/*.js"
// export (to TypeScript sources) does not reach.
const jpg = fileURLToPath(new URL("./node_modules/neuroglancer/src/third_party/jpgjs/jpg.js", import.meta.url));
const webWorker = fileURLToPath(new URL("./node_modules/web-worker/src/browser/index.js", import.meta.url));
// chunkmirage's browser engine, from its repository (a submodule: vendor/chunkmirage).
const chunkmirage = fileURLToPath(new URL("./vendor/chunkmirage/web/src/", import.meta.url));
// The Zarr Vectors plugin from this checkout, whatever node_modules links to (a shared
// node_modules would otherwise build another checkout's copy). Its package.json exports.
const zarrVectors = fileURLToPath(new URL("./plugins/zarr-vectors/src/", import.meta.url));

const root = fileURLToPath(new URL(".", import.meta.url));
const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

/** This repository's commit, short, marked when the tree has uncommitted changes (CI's GITHUB_SHA when git cannot say). */
function commitOf(): string {
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    const commit = git("rev-parse", "--short=12", "HEAD");
    return git("status", "--porcelain", "--untracked-files=no") === "" ? commit : `${commit}+changes`;
  } catch {
    return process.env.GITHUB_SHA?.slice(0, 12) ?? "unknown";
  }
}

/**
 * CodeMirror, a tenth of what the page downloads before it starts, fetched
 * when a code box is first shown: Neuroglancer's imports of it get a
 * stand-in (src/engine/code_editor/stand_in.ts), and `codemirror-itself/…`
 * is the package, from where the fork finds it.  Its styles stay as they are.
 */
function codeEditorLater(): Plugin {
  const here = fileURLToPath(new URL("./src/engine/code_editor/", import.meta.url));
  const user = fileURLToPath(new URL("./node_modules/neuroglancer/src/widget/shader_code_widget.ts", import.meta.url));
  // Where the link leads, whatever the checkout's folder is called.
  const fork = fileURLToPath(new URL("./node_modules/neuroglancer/", import.meta.url));
  const sources = existsSync(fork) ? `${realpathSync(fork)}/src/` : "/neuroglancer/src/";
  return {
    name: "ngplatform-code-editor-later",
    enforce: "pre",
    resolveId(source, importer) {
      if (source.startsWith("codemirror-itself/")) return this.resolve(source.replace("-itself", ""), realpathSync(user), { skipSelf: true });
      // (Only the fork's own files: CodeMirror's addons ask for it by a path.)
      if (importer === undefined || !(importer.startsWith(sources) || importer.includes("/neuroglancer/src/"))) return null;
      if (source === "codemirror") return `${here}stand_in.ts`;
      return /^codemirror\/(mode|addon)\/.*\.js$/.test(source) ? `${here}nothing.ts` : null;
    },
  };
}

/**
 * What this build is (src/platform/build_info.ts), and a warning when the
 * Neuroglancer checkout beside this one is not at the commit package.json
 * pins: the build would then differ from CI's and the deploy's.
 */
function buildInfo(): BuildInfo {
  const check = neuroglancerCheck(root);
  for (const problem of check.problems) console.warn(`\x1b[33mwarning: Neuroglancer: ${problem}\x1b[0m`);
  return {
    version: pkg.version,
    commit: commitOf(),
    date: new Date().toISOString(),
    neuroglancer: { commit: check.commit ? `${check.commit.slice(0, 12)}${check.dirty ? "+changes" : ""}` : "unknown", pin: check.pin?.slice(0, 12) ?? "unknown" },
  };
}
const BUILD = buildInfo();

/**
 * The Content Security Policy (src/platform/csp.ts) in the built pages,
 * just after their charset (which must come in the first 1024 bytes) and
 * before anything it governs.  The dev server goes without (Vite there
 * injects styles inline and talks to the page over a socket).
 */
function contentSecurity(): Plugin {
  return {
    name: "ngplatform-content-security-policy",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html) {
        const meta = `<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy()}" />`;
        if (!/<meta charset="utf-8" \/>/.test(html)) throw new Error("index.html: no <meta charset> to put the Content-Security-Policy after");
        return html.replace(/<meta charset="utf-8" \/>/, (charset) => `${charset}\n    ${meta}`);
      },
    },
  };
}

/** The fonts served with the app (public/fonts), kept by the service worker with the page. */
const FONTS = readdirSync(new URL("./public/fonts/", import.meta.url)).filter((f) => /\.(woff2|css)$/.test(f)).map((f) => `fonts/${f}`);

/**
 * The service worker (src/sw.ts), bundled on its own into sw.js beside the
 * page: a classic script, as a service worker registered without
 * `type: "module"` must be.  Served from memory by the dev server.
 */
function serviceWorker(): Plugin {
  const bundle = async (precache: string[] = []) => {
    const out = await esbuild({
      entryPoints: [fileURLToPath(new URL("./src/sw.ts", import.meta.url))],
      bundle: true,
      format: "iife",
      target: "es2022",
      minify: true,
      write: false,
      alias: { "chunkmirage-web": chunkmirage.replace(/\/$/, "") },
      // The worker's version: a new build's worker drops the caches of older ones.
      // The files it keeps for the app to open offline (none from the dev server).
      define: {
        __SW_VERSION__: JSON.stringify(`${pkg.version}-${Date.now().toString(36)}`),
        __SW_PRECACHE__: JSON.stringify(precache),
      },
      resolveExtensions: [".ts", ".js"],
    });
    return out.outputFiles[0].text;
  };
  return {
    name: "ngplatform-service-worker",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split("?")[0] !== "/sw.js") return next();
        bundle().then(
          (text) => {
            res.setHeader("content-type", "text/javascript");
            res.end(text);
          },
          (e: Error) => next(e),
        );
      });
    },
    async generateBundle(_options, output) {
      // The main page's build only (Vite builds each worker apart, through these plugins too).
      const files: BuiltFile[] = Object.values(output).map((f) =>
        f.type === "chunk"
          ? { fileName: f.fileName, type: "chunk", isEntry: f.isEntry, isDynamicEntry: f.isDynamicEntry, facadeModuleId: f.facadeModuleId, imports: f.imports, css: [...(f.viteMetadata?.importedCss ?? [])] }
          : { fileName: f.fileName, type: "asset" },
      );
      if (!files.some((f) => f.isEntry && /index\.html$/.test(f.facadeModuleId ?? ""))) return;
      this.emitFile({ type: "asset", fileName: "sw.js", source: await bundle(shellFiles(files, ["favicon.svg", "theme.js", ...FONTS])) });
    },
  };
}

/**
 * Model files for local development (MedSAM2's, from tools/medsam2/): the
 * dev server serves the repository's models/ folder at /models/, where the
 * app looks for them by default. Not in public/, so a build never copies
 * them into the app (or the site, or the local app's wheel).
 */
function localModels(): Plugin {
  const dir = fileURLToPath(new URL("./models/", import.meta.url));
  return {
    name: "ngplatform-local-models",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = decodeURIComponent((req.url ?? "").split("?")[0]);
        if (!path.startsWith("/models/")) return next();
        const file = resolve(dir, path.slice("/models/".length));
        let size = 0;
        try {
          size = file.startsWith(dir) ? statSync(file).size : 0;
        } catch {
          size = 0;
        }
        if (!size) {
          res.statusCode = 404;
          return res.end();
        }
        res.setHeader("Content-Type", file.endsWith(".json") ? "application/json" : "application/octet-stream");
        res.setHeader("Content-Length", String(size));
        res.end(readFileSync(file));
      });
    },
  };
}

/**
 * What the build is, as files beside the page, for a local app (runner/ngplatform_local) to keep level
 * with the deployed site: build.json (this build's BuildInfo and the runner API it needs) and files.json
 * (every file of the build, its size and SHA-256, source maps left out as the deploy leaves them out).
 * The local app compares the site's build.json with its own and, when the site's is newer, fetches the
 * files files.json lists, checking each.
 */
function buildManifest(): Plugin {
  let root = "";
  return {
    name: "ngplatform-build-manifest",
    apply: "build",
    configResolved(config) {
      root = resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      let entries: string[];
      try {
        entries = readdirSync(root, { recursive: true }) as string[];
      } catch {
        return;
      }
      // (Vite builds each worker apart, through these plugins too: only the page's build writes them, last.)
      if (!entries.includes("index.html")) return;
      const info = { ...BUILD, runnerApi: RUNNER_API };
      writeFileSync(join(root, "build.json"), `${JSON.stringify(info, null, 2)}\n`);
      // (build.json is new since `entries` was read, unless the folder held an earlier build.)
      const files = [...new Set([...entries, "build.json"])]
        .map((f) => f.split(sep).join("/"))
        .filter((f) => statSync(join(root, f)).isFile() && !f.endsWith(".map") && f !== "files.json")
        .sort()
        .map((f) => {
          const data = readFileSync(join(root, f));
          return { path: relative(root, join(root, f)).split(sep).join("/"), size: data.length, sha256: createHash("sha256").update(data).digest("hex") };
        });
      writeFileSync(join(root, "files.json"), `${JSON.stringify({ commit: BUILD.commit, files }, null, 1)}\n`);
    },
  };
}

/**
 * Zarr Vectors' Neuroglancer module is on by default, and main.ts waits for
 * it before it builds the shell; as a dynamic import it would start to
 * download only once the main bundle has run.  Listed as a module preload
 * in the page, it downloads alongside the main bundle.
 */
function preloadDefaultPlugin(): Plugin {
  return {
    name: "ngplatform-preload-default-plugin",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        if (ctx.bundle === undefined || !ctx.filename.endsWith("index.html")) return html;
        const chunks = Object.values(ctx.bundle).flatMap((c) => (c.type === "chunk" ? [c] : []));
        const entry = chunks.find((c) => c.isDynamicEntry && /zarr-vectors\/src\/register_default\.ts$/.test(c.facadeModuleId ?? ""));
        if (entry === undefined) return html;
        const files = [entry.fileName, ...entry.imports].filter((f) => !html.includes(`/${f}"`));
        return files.map((f) => ({ tag: "link", attrs: { rel: "modulepreload", crossorigin: true, href: `./${f}` }, injectTo: "head" as const }));
      },
    },
  };
}

export default defineConfig({
  plugins: [codeEditorLater(), serviceWorker(), preloadDefaultPlugin(), contentSecurity(), buildManifest(), localModels()],
  define: {
    __BUILD_INFO__: JSON.stringify(BUILD),
  },
  // Relative asset URLs, so the built app can be served from any path: a
  // bucket prefix, GitHub Pages, or an artifact host.
  base: "",
  resolve: {
    alias: [
      { find: /^@ngplatform\/sdk$/, replacement: `${sdk}index.ts` },
      { find: /^@ngplatform\/sdk\/(.*)$/, replacement: `${sdk}$1.ts` },
      { find: /^neuroglancer\/unstable\/third_party\/jpgjs\/jpg\.js$/, replacement: jpg },
      { find: /^chunkmirage-web\/(.*)$/, replacement: `${chunkmirage}$1` },
      { find: /^neuroglancer-zarr-vectors$/, replacement: `${zarrVectors}register_default.ts` },
      { find: /^neuroglancer-zarr-vectors\/source-url$/, replacement: `${zarrVectors}source_url.ts` },
      { find: /^neuroglancer-zarr-vectors\/(backend|async_computation|reader)$/, replacement: `${zarrVectors}$1.ts` },
      // geotiff's worker pool (chunkmirage reads GeoTIFFs with it) imports web-worker, whose
      // browser build the conditions above (Neuroglancer's, in place of Vite's defaults) miss.
      { find: /^web-worker$/, replacement: webWorker },
    ],
    conditions: [
      "neuroglancer/datasource:none_by_default",
      "neuroglancer/datasource/zarr:enabled",
      "neuroglancer/datasource/nifti:enabled",
      // N5: the Human Organ Atlas's whole-organ HiP-CT (e.g. S-21-46) is published as N5.
      "neuroglancer/datasource/n5:enabled",
      "neuroglancer/datasource/precomputed:enabled",
      // Graphene: segments that are merged and split (a PyChunkedGraph server's, or the Proofreading plugin's service).
      "neuroglancer/datasource/graphene:enabled",
    ],
  },
  esbuild: {
    // Neuroglancer's sources use decorators.
    target: "es2022",
  },
  worker: {
    // Neuroglancer's workers use dynamic imports.
    format: "es",
  },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 4 * 1024 * 1024,
    // Source maps beside the files but not linked from them: the page does
    // not load them, and a stack saved from Activity can be read against them.
    sourcemap: "hidden",
    assetsDir: "assets",
    rollupOptions: {
      // The app, plain Neuroglancer with the plugins' formats, and the page
      // the AWS sign-in returns to (src/aws_signed_in.ts).
      input: { main: "index.html", neuroglancer: "neuroglancer.html", awsSignedIn: "aws-signed-in.html" },
    },
  },
  server: {
    fs: { allow: [".."] },
  },
  optimizeDeps: {
    entries: [
      "index.html",
      "neuroglancer.html",
      "src/engine/workers/chunk_worker.ts",
      "src/engine/workers/async_worker.ts",
    ],
    // Neuroglancer's `new URL(..., import.meta.url)` workers defeat esbuild's
    // dependency pre-bundling.
    exclude: ["neuroglancer", "neuroglancer-zarr-vectors"],
  },
  test: {
    // The platform's tests, and each plugin's (zarr-vectors runs its own: see package.json).
    include: ["tests/**/*.test.ts", "plugins/*/tests/**/*.test.ts"],
    environment: "node",
  },
});
