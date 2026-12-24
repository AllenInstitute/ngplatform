// @vitest-environment dom
/**
 * What the user sees of pieces of an image that could not be read
 * (src/ui/unread.ts): one line an image in the Activity log, naming it and
 * how many, changed in place as more come, with Try again on it.
 */
import { describe, expect, it, vi } from "vitest";
import type { PieceNotes } from "../src/sdk/pieces.js";
import { ActivityLog } from "../src/ui/panels/activity.js";
import { addressOf } from "../src/core/image_address.js";
import { UnreadPieces } from "../src/ui/unread.js";

const notes = (n: Partial<PieceNotes>): PieceNotes => ({ failed: [], refused: [], read: [], damaged: [], problems: [], folders: [], ...n });
const pieces = (at: string, from: number, to: number) => Array.from({ length: to - from }, (_, i) => `${at}/0/c/${from + i}`);

const A = "https://a.test/brain.ome.zarr";
function world(layers = [
  { name: "Brain", sources: [`zarr3://${A}/`] },
  { name: "Labels", sources: ["precomputed://gs://bucket/some labels"] },
]) {
  const log = new ActivityLog();
  const again = vi.fn();
  const unread = new UnreadPieces({ layers: () => layers, say: (...line) => log.say(...line), readAgain: again });
  const lines = () => [...log.element.querySelectorAll("li")].map((li) => li.querySelector("span")!.textContent!);
  const button = () => log.element.querySelector("button");
  return { log, unread, again, lines, button, layers };
}

describe("addresses of images and their pieces", () => {
  it("are the same however the store is reached", () => {
    expect(addressOf("zarr3://https://a.test/x.zarr/")).toBe("https://a.test/x.zarr");
    expect(addressOf("https://a.test/x.zarr/|zarr3:")).toBe("https://a.test/x.zarr");
    for (const url of ["precomputed://gs://b/k e/y/", "gs+google://b/k e/y|precomputed:", "https://storage.googleapis.com/storage/v1/b/b/o/k%20e%2Fy?alt=media&neuroglancer=1", "https://storage.googleapis.com/b/k%20e/y"]) {
      expect(addressOf(url)).toBe("gs://b/k e/y");
    }
    for (const url of ["zarr://s3://b/k", "s3+aws://b/k|zarr2:", "https://b.s3.amazonaws.com/k?X-Amz-Signature=1", "https://b.s3.eu-west-2.amazonaws.com/k", "https://s3.amazonaws.com/b/k"]) expect(addressOf(url)).toBe("s3://b/k");
  });
});

describe("pieces that could not be read", () => {
  it("are one line an image, its number kept up to date, with Try again", () => {
    const { unread, lines, button, again } = world();
    unread.note(notes({ failed: pieces(A, 0, 1) }));
    expect(lines()).toEqual(["Brain: 1 piece could not be read, so part of the image is missing from the views."]);
    const first = button()!;
    // The same piece again (it was asked for again) is not another.
    unread.note(notes({ failed: pieces(A, 0, 1200) }));
    unread.note(notes({ failed: ["https://storage.googleapis.com/storage/v1/b/bucket/o/some%20labels%2F0-64"] }));
    expect(lines()).toEqual([
      "Labels: 1 piece could not be read, so part of the image is missing from the views.",
      "Brain: 1,200 pieces could not be read, so parts of the image are missing from the views.",
    ]);
    expect(unread.failing()).toBe(2);
    // The button is the same one, so it keeps the keyboard's focus.
    const brain = [...document.createElement("div").appendChild(first.closest("ol")!).querySelectorAll("button")][1];
    expect(brain).toBe(first);
    expect(first.type).toBe("button");
    expect(first.textContent).toBe("Try again");
    first.click();
    expect(again.mock.calls).toEqual([[`zarr3://${A}/`]]);
  });

  it("asked for again: counted down as they are read, then the line says so", () => {
    const { unread, lines, button } = world();
    unread.note(notes({ failed: pieces(A, 0, 3), refused: pieces(A, 3, 4), folders: [`${A}/`] }));
    button()!.click();
    expect(lines()).toEqual(["Brain: 4 pieces that could not be read are read again as the views need them."]);
    expect(unread.failing()).toBe(0);
    unread.note(notes({ read: pieces(A, 0, 2), failed: pieces(A, 2, 3) }));
    expect(lines()).toEqual(["Brain: 1 piece could not be read, so part of the image is missing from the views."]);
    button()!.click();
    unread.note(notes({ read: pieces(A, 2, 4) }));
    expect(lines()).toEqual(["Brain: the pieces that could not be read have now been read."]);
    expect(button()).toBeNull();
    expect(unread.failing()).toBe(0);
  });

  it("refused (403): said apart, as they may never have been stored; every one refused is no access", () => {
    const { unread, lines } = world();
    unread.note(notes({ refused: pieces(A, 0, 5) }));
    expect(lines()).toEqual(["Brain: the server refused access to every piece asked for (403). You may need to sign in, or ask whoever keeps the data."]);
    expect(unread.failing()).toBe(1);
    unread.note(notes({ folders: [`${A}/0/`] }));
    expect(lines()).toEqual(["Brain: the server refused 5 pieces (403), shown as empty. Some servers answer this for pieces that were never stored."]);
    expect(unread.failing()).toBe(0);
    unread.note(notes({ failed: pieces(A, 9, 10) }));
    expect(lines()[0]).toBe("Brain: 1 piece could not be read, so part of the image is missing from the views. The server refused 5 more (403).");
  });

  it("of an image that is not a layer are named by their server, and of a layer taken away are not counted", () => {
    const { unread, lines, layers } = world();
    unread.note(notes({ failed: ["https://other.test/x/0"] }));
    expect(lines()[0]).toBe("Data from other.test: 1 piece could not be read, so part of the image is missing from the views.");
    unread.note(notes({ failed: pieces(A, 0, 1) }));
    expect(unread.failing()).toBe(1);
    layers.splice(0, 1);
    expect(unread.failing()).toBe(0);
  });
});
