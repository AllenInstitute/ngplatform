/**
 * Where a sign-in is kept: this tab, until it is closed.
 *
 * The app's address is shared with other sites, and a script on any of them
 * can read what the browser keeps for that address between visits
 * (localStorage, IndexedDB).  So tokens, keys and the accounts they belong to
 * are kept in the tab's own sessionStorage: a reload keeps them, another tab
 * does not have them, and they go when the tab is closed.  A browser that
 * refuses sessionStorage keeps them in memory, for this page only.
 *
 * Settings that say nothing of a sign-in may stay in localStorage.
 */
export type VisitStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

/** A storage in memory: gone with the page. */
export function memoryStorage(): VisitStorage {
  const kept = new Map<string, string>();
  return {
    getItem: (key) => kept.get(key) ?? null,
    setItem: (key, value) => void kept.set(key, String(value)),
    removeItem: (key) => void kept.delete(key),
    key: (index) => [...kept.keys()][index] ?? null,
    get length() {
      return kept.size;
    },
  };
}

let inMemory: VisitStorage | undefined;

/** This visit's storage: the tab's, or this page's memory where the browser refuses it. */
export function visitStorage(): VisitStorage {
  try {
    const tab = globalThis.sessionStorage;
    // Reading it throws where it is refused.
    if (tab !== undefined && tab.length >= 0) return tab;
  } catch {
    // Refused: in memory.
  }
  return (inMemory ??= memoryStorage());
}
