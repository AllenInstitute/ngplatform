/**
 * Sign-ins that earlier versions kept in the browser between visits
 * (localStorage), where every site at this address could read them.  They
 * are kept for the visit only now (src/sdk/visit_storage.ts), so what is
 * left over is removed as the app starts, before anything can read it.
 */
const KEYS = new Set([
  // The Google accounts and their tokens; the first version's one token.
  "ngplatform.google.accounts",
  "ngplatform.google.token",
  // The AWS sign-in: its email and tokens.
  "ngplatform.aws.session",
  // The pairings with runners: their addresses and tokens.
  "ngplatform.runner",
  "ngplatform.hosts",
]);

/** Neuroglancer's own key for a middleauth server's token. */
const MIDDLEAUTH = /^auth_token(_v\d+)?_/;

/** Removes the sign-ins kept between visits; returns how many there were. */
export function forgetSavedSignIns(browser?: Pick<Storage, "removeItem" | "key" | "length">): number {
  try {
    const storage = browser ?? localStorage;
    const found = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter((key): key is string => key !== null && (KEYS.has(key) || MIDDLEAUTH.test(key)));
    for (const key of found) storage.removeItem(key);
    return found.length;
  } catch {
    // No storage: nothing was kept.
    return 0;
  }
}
