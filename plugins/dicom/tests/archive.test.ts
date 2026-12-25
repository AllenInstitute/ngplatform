import { describe, expect, it, vi } from "vitest";
import { Archive, PartReader, searchQuery, SignInNeeded } from "../archive.js";
import { ArchiveSession, archiveUrl } from "../session.js";

const bytes = (s: string) => new TextEncoder().encode(s);
const answer = (body: BodyInit | null, type = "application/dicom+json", status = 200) => new Response(body, { status, headers: { "Content-Type": type } });

describe("search", () => {
  it("asks for any part of a name, whole numbers, a span of dates", () => {
    const q = new URLSearchParams(searchQuery({ patient: "Smith, Anna", patientId: " 7 ", from: "2026-01-02", kind: "MR" }, 50));
    expect(q.get("PatientName")).toBe("*Smith*Anna*");
    expect(q.get("PatientID")).toBe("7");
    expect(q.get("StudyDate")).toBe("20260102-");
    expect(q.get("ModalitiesInStudy")).toBe("MR");
    expect(q.get("offset")).toBe("50");
    expect(new URLSearchParams(searchQuery({ patient: "Smi?h*" })).get("PatientName")).toBe("Smi?h*");
    expect(new URLSearchParams(searchQuery({})).has("PatientName")).toBe(false);
  });

  it("reads studies, and says what a refusal means", async () => {
    const study = { "0020000D": { vr: "UI", Value: ["1.2"] }, "00100010": { vr: "PN", Value: [{ Alphabetic: "Smith^Anna^^Dr" }] }, "00080020": { vr: "DA", Value: ["20260131"] }, "00080061": { vr: "CS", Value: ["CT", "SEG"] }, "00100020": { vr: "LO" } };
    expect(await new Archive(async () => answer(JSON.stringify([study]))).studies({})).toEqual([{ uid: "1.2", patient: "Smith Anna Dr", patientId: "", date: "2026-01-31", description: "", kinds: ["CT", "SEG"], images: undefined }]);
    expect(await new Archive(async () => new Response(null, { status: 204 })).studies({})).toEqual([]);
    await expect(new Archive(async () => answer("", "text/html", 401)).studies({})).rejects.toThrow(SignInNeeded);
    await expect(new Archive(async () => answer("<html>", "text/html")).studies({})).rejects.toThrow("not a DICOMweb archive");
  });
});

describe("files", () => {
  // Contents that look like marks, and like headers.
  const parts = [bytes("one\r\n--"), bytes("\r\n\r\n--bee not quite"), new Uint8Array([13, 10, 45, 45, 98, 13, 10, 0, 255]), bytes("")];
  const whole = async () => new Uint8Array(await new Blob([...parts.flatMap((p) => ["--beef\r\nContent-Type: application/dicom\r\nContent-Length: 3\r\n\r\n", p, "\r\n"]), "--beef--\r\n"]).arrayBuffer());

  it("are cut out of the answer however it arrives", async () => {
    const data = await whole();
    for (const size of [1, 2, 3, 7, 50, data.length]) {
      const got: Blob[] = [];
      const reader = new PartReader("beef", (p) => got.push(p));
      for (let i = 0; i < data.length; i += size) reader.push(data.subarray(i, i + size));
      expect(reader.ended).toBe(true);
      expect(await Promise.all(got.map(async (g) => [...new Uint8Array(await g.arrayBuffer())]))).toEqual(parts.map((p) => [...p]));
    }
  });

  it("broken off are not taken for whole", async () => {
    const data = (await whole()).slice(0, -6);
    await expect(new Archive(async () => answer(data, 'multipart/related; type="application/dicom"; boundary=beef')).files("1", "2")).rejects.toThrow("broke off after 3 files");
  });

  it("are asked for as kept, and the archive's own way when it does not know that", async () => {
    const asked: string[] = [];
    const data = await whole();
    const archive = new Archive(async (_path, init) => {
      asked.push((init!.headers as Record<string, string>).Accept);
      return asked.length === 1 ? answer("", "text/plain", 406) : answer(data, 'multipart/related; boundary="beef"; type="application/dicom"');
    });
    expect((await archive.files("1", "2")).map((f) => f.name)).toEqual(["00001.dcm", "00002.dcm", "00003.dcm", "00004.dcm"]);
    expect(asked).toEqual(['multipart/related; type="application/dicom"; transfer-syntax=*', 'multipart/related; type="application/dicom"']);
  });

  it("refused by the archive are not said to be sent", async () => {
    const refused = { "00081198": { vr: "SQ", Value: [{ "00081197": { vr: "US", Value: [272] } }] } };
    await expect(new Archive(async () => answer(JSON.stringify(refused), undefined, 409)).send(new Blob(["x"]))).rejects.toThrow("reason 272");
    await expect(new Archive(async () => answer(JSON.stringify(refused))).send(new Blob(["x"]))).rejects.toThrow("refused");
    await new Archive(async () => answer("{}")).send(new Blob(["x"]));
  });
});

describe("session", () => {
  const make = (fetchImpl: typeof fetch) => {
    const kept = new Map<string, unknown>();
    const stored = new Map<string, string>();
    const show = vi.fn(async () => true);
    const ctx = { settings: { get: (k: string) => kept.get(k), set: (k: string, v: unknown) => kept.set(k, v) }, hosts: { list: () => [] }, workspace: { local: { show } }, ui: { toast: vi.fn() } };
    const session = new ArchiveSession(ctx as never, { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => void stored.set(k, v), removeItem: (k) => void stored.delete(k) }, fetchImpl);
    return { session, kept, stored, show };
  };

  it("sends a sign-in to its own archive only, and keeps it out of the settings", async () => {
    const seen: [string, string | undefined][] = [];
    const { session, kept, stored } = make((async (url: string, init: RequestInit) => {
      const who = (init.headers as Record<string, string>).Authorization;
      seen.push([url.split("/studies")[0], who]);
      return who === undefined ? answer("", "text/plain", 401) : answer("[]");
    }) as never);
    session.use({ url: "https://a.example/dw" });
    await session.find();
    expect(session.wantsSignIn).toBe(true);
    session.signIn("anna", "pass:wörd");
    await session.find();
    expect(session.found).toEqual([]);
    session.use({ url: "https://b.example/dw" });
    await session.find();
    expect(seen.map(([u, w]) => [u, w === undefined])).toEqual([["https://a.example/dw", true], ["https://a.example/dw", false], ["https://b.example/dw", true]]);
    expect(new TextDecoder().decode(Uint8Array.from(atob(seen[1][1]!.slice(6)), (c) => c.charCodeAt(0)))).toBe("anna:pass:wörd");
    expect(JSON.stringify([...kept])).not.toContain(seen[1][1]!.slice(6));
    expect(stored.size).toBe(1);
  });

  it("drops an answer that comes after another search", async () => {
    let first!: (r: Response) => void;
    let n = 0;
    const { session } = make((() => (n++ === 0 ? new Promise<Response>((r) => (first = r)) : Promise.resolve(answer("[]")))) as never);
    session.use({ url: "https://a.example/dw" });
    const slow = session.find();
    await session.find();
    first(answer(JSON.stringify([{ "0020000D": { Value: ["1"] } }])));
    await slow;
    expect(session.found).toEqual([]);
    expect(session.busy).toBeUndefined();
  });

  it("takes an address with no sign-in in it", () => {
    expect(archiveUrl("pacs.example/dicom-web/")).toBe("https://pacs.example/dicom-web");
    expect(archiveUrl("http://localhost:8042/dicom-web?x=1")).toBe("http://localhost:8042/dicom-web");
    expect(archiveUrl("https://me:secret@pacs.example/dw")).toBeUndefined();
    expect(archiveUrl("")).toBeUndefined();
  });
});
