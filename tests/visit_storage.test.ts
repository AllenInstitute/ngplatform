// @vitest-environment dom
/**
 * Sign-ins are kept for the visit: in the tab's storage and never in the
 * browser's, what earlier versions left there removed, and the viewer's own
 * middleauth credentials using the same tokens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VisitMiddleAuthProvider } from "../src/engine/middleauth_credentials.js";
import { type AuthEnvironment, browserAuthEnvironment, middleauthProvider, middleauthTokens } from "../src/platform/auth.js";
import { browserAwsEnvironment } from "../src/platform/aws_auth.js";
import { browserGoogleEnvironment, GoogleSignIn } from "../src/platform/google_auth.js";
import { HostList } from "../src/platform/hosts.js";
import { RunnerService } from "../src/platform/runner.js";
import { forgetSavedSignIns } from "../src/platform/saved_sign_ins.js";
import { memoryStorage, visitStorage } from "../src/sdk/visit_storage.js";
import { browserSignIn, signInHeaders } from "../plugins/luxar/sign_in.js";

const LOGIN = "https://auth.example.org/sticky_auth";
const APP = "https://data.example.org";
const KEY = `auth_token_v2_${LOGIN}`;
const token = (accessToken: string, appUrls = [APP]) => ({ tokenType: "Bearer", accessToken, url: LOGIN, appUrls });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe("the visit's storage", () => {
  it("is the tab's, and this page's memory where the browser refuses it", () => {
    expect(visitStorage()).toBe(sessionStorage);
    vi.stubGlobal("sessionStorage", undefined);
    const memory = visitStorage();
    memory.setItem("a", "1");
    expect(visitStorage().getItem("a")).toBe("1");
    expect([memory.length, memory.key(0), memory.key(1)]).toEqual([1, "a", null]);
    memory.removeItem("a");
    expect(memory.getItem("a")).toBeNull();
  });

  it("is where every sign-in is kept", () => {
    expect(browserAuthEnvironment().storage).toBe(sessionStorage);
    expect(browserGoogleEnvironment().storage).toBe(sessionStorage);
    vi.stubGlobal("BroadcastChannel", class {});
    expect(browserAwsEnvironment().storage).toBe(sessionStorage);
    expect(browserSignIn().storage).toBe(sessionStorage);
  });
});

describe("sign-ins earlier versions kept between visits", () => {
  it("are removed as the app starts; settings stay", () => {
    const signIns = [KEY, "auth_token_v2_https://other.example.org", "ngplatform.google.accounts", "ngplatform.google.token", "ngplatform.aws.session", "ngplatform.runner", "ngplatform.hosts"];
    const settings = ["ngplatform.google.clientId", "ngplatform.aws.config", "ngplatform.auth.rules", "ngplatform.auth.servers", "ngplatform.hosts.preferred", "ngplatform.theme", "someone-elses"];
    for (const key of [...signIns, ...settings]) localStorage.setItem(key, "x");
    expect(forgetSavedSignIns()).toBe(signIns.length);
    expect(Object.keys(localStorage).sort()).toEqual([...settings].sort());
    expect(forgetSavedSignIns()).toBe(0);
  });

  it("are not taken up: a Google account of an earlier visit is forgotten", () => {
    localStorage.setItem("ngplatform.google.accounts", JSON.stringify({ default: "me@example.org", accounts: [{ email: "me@example.org", token: { accessToken: "old", expiresAt: Date.now() + 3600_000, scope: "" } }] }));
    expect(new GoogleSignIn(browserGoogleEnvironment(), "client").accounts()).toEqual([]);
  });
});

describe("the middleauth sign-in", () => {
  /** A sign-in window that answers with `answer()`'s token as soon as it opens. */
  function environment(answer: () => string): AuthEnvironment & { opened: string[] } {
    const opened: string[] = [];
    let tell: (event: MessageEvent) => void = () => {};
    return {
      opened,
      fetch: (async () => new Response(JSON.stringify({ login_url: LOGIN }))) as unknown as typeof fetch,
      storage: visitStorage(),
      openWindow: (url) => {
        opened.push(url);
        const popup = { closed: false, close: () => {} } as unknown as Window;
        setTimeout(() => tell({ source: popup, data: { token: answer(), app_urls: [APP] } } as unknown as MessageEvent));
        return popup;
      },
      onMessage: (listener) => ((tell = listener), () => {}),
      origin: "https://app.example.org",
    };
  }
  const press = async () => {
    const button = await vi.waitFor(() => {
      const found = [...document.querySelectorAll("button")].find((b) => /login/i.test(b.textContent ?? ""));
      if (found === undefined) throw new Error("no button yet");
      return found;
    });
    button.click();
  };

  it("made in Settings is the one the viewer uses, kept in the tab only", async () => {
    const env = environment(() => "t1");
    const [service] = await middleauthProvider(env).services({ sources: [`precomputed://middleauth+${APP}/seg`], manual: [] });
    await service.signIn!();
    expect(JSON.parse(sessionStorage.getItem(KEY)!)).toEqual(token("t1"));
    expect(localStorage.length).toBe(0);
    // Neuroglancer names the server as `auth_info` does, a trailing slash included.
    const provider = new VisitMiddleAuthProvider(middleauthTokens(env), `${LOGIN}/`);
    expect((await provider.get()).credentials).toEqual(token("t1"));
    expect(env.opened).toHaveLength(1);
  });

  it("asked for by the viewer shows in Settings and serves Luxar, still only to the servers it lists", async () => {
    const env = environment(() => "t2");
    const provider = new VisitMiddleAuthProvider(middleauthTokens(env), LOGIN);
    const got = provider.get();
    await press();
    expect((await got).credentials.accessToken).toBe("t2");
    expect(localStorage.length).toBe(0);
    const [service] = await middleauthProvider(env).services({ sources: [], manual: [] });
    expect(service.id).toBe(`middleauth:${LOGIN}`);
    const luxar = { fetch: env.fetch, storage: browserSignIn().storage };
    expect(await signInHeaders({ kind: "middleauth", app: APP }, luxar)).toEqual([{ prefix: `${APP}/`, value: "Bearer t2" }]);
    expect(await signInHeaders({ kind: "middleauth", app: "https://hostile.example.org" }, luxar)).toEqual([]);
  });

  it("refused by a server is asked for again, unless Settings signed in meanwhile", async () => {
    let n = 0;
    const env = environment(() => `new${++n}`);
    sessionStorage.setItem(KEY, JSON.stringify(token("old")));
    const provider = new VisitMiddleAuthProvider(middleauthTokens(env), LOGIN);
    const old = await provider.get();
    expect(old.credentials.accessToken).toBe("old");
    sessionStorage.setItem(KEY, JSON.stringify(token("settings")));
    const second = await provider.get(old);
    expect(second.credentials.accessToken).toBe("settings");
    const third = provider.get(second);
    await press();
    expect((await third).credentials.accessToken).toBe("new1");
  });
});

describe("a runner's pairing", () => {
  it("is kept for the visit; the preferred computer's name, a setting, is kept between visits", () => {
    const tab = memoryStorage();
    const browser = memoryStorage();
    tab.setItem("ngplatform.hosts", JSON.stringify([{ name: "workstation", address: "http://127.0.0.1:9000", token: "token-0123456789abcdef" }]));
    const hosts = new HostList(new RunnerService(tab), tab);
    hosts.settings = browser;
    hosts.prefer("workstation");
    expect(hosts.preferred()).toBe("workstation");
    expect([browser.length, browser.getItem("ngplatform.hosts.preferred")]).toEqual([1, "workstation"]);
    // The next visit: not paired, until its link is opened again.
    const next = new HostList(new RunnerService(memoryStorage()), memoryStorage());
    next.settings = browser;
    expect(next.names()).toEqual([]);
    expect(next.preferred()).toBeUndefined();
  });
});
