/**
 * Whether a file saved gets its record beside it, as `<name>.record.json`
 * (src/sdk/record.ts): yes, unless turned off in Settings › Storage.  Kept in
 * this browser.  A format that holds its record inside is not asked.
 */
const KEY = "ngplatform.recordFiles";

export function recordFiles(): boolean {
  try {
    return globalThis.localStorage?.getItem(KEY) !== "0";
  } catch {
    return true;
  }
}

export function setRecordFiles(on: boolean): void {
  try {
    if (on) globalThis.localStorage?.removeItem(KEY);
    else globalThis.localStorage?.setItem(KEY, "0");
  } catch {
    // Storage refused (private window, sandbox): the setting just is not kept.
  }
}
