/**
 * Settings › Sign-in, AWS: who is signed in and until when, the folders
 * this person is invited to (each opened in place to find its datasets,
 * which are added with a click), Sign in, Sign out and Check; and the AWS
 * sign-in's setup (the site's user pool, app client, sign-in domain and key
 * service), replaceable in this browser.
 */
import { withFormat } from "../../core/state_io.js";
import { statusLabel } from "../../platform/auth.js";
import { type AwsSignIn, awsStatus, CONFIG_FIELDS, type FolderListing } from "../../platform/aws_auth.js";
import { card, emptyState, field } from "../../sdk/dom.js";
import { clear, h } from "../dom.js";
import { closeSheet, toast } from "../overlays.js";
import type { Workbench } from "../workbench.js";

/** Folder names that are datasets themselves, and the source each is added with. */
const DATASET = /\.(zarrvectors|zv|zarr|n5)\/$/i;
/** Files whose presence makes a folder a dataset (Zarr, OME-Zarr, Neuroglancer precomputed). */
const DATASET_FILES = /\/(zarr\.json|\.zattrs|\.zgroup|\.zarray|info|attributes\.json)$/;

/** The source a dataset folder is added with: the platform's address (`s3+aws://`), and the Zarr Vectors format named. */
export function datasetSource(folder: string): string {
  const address = folder.replace(/^s3:\/\//, "s3+aws://");
  return withFormat(address);
}

/** The last name of a folder (`s3://b/x/y.zarr/` → `y.zarr`). */
export function folderName(folder: string): string {
  return folder.replace(/\/$/, "").split("/").pop() ?? folder;
}

function error(wb: Workbench, message: string): void {
  wb.log.add(message, "error", "Auth");
  toast(message, "error");
}

export function awsCard(wb: Workbench, aws: AwsSignIn, openSetup: () => void): { element: HTMLDetailsElement; dispose: () => void } {
  const body = h("div", { class: "list auth-list" });
  const element = card(
    "sign-in.aws",
    "AWS",
    {
      open: true,
      info: "For private S3 folders you have been invited to (s3+aws://), read-only. Kept until this tab is closed, never in the link. Each folder is read with its own keys, which last an hour and are renewed by themselves.",
    },
    body,
  );
  /** The folder open in the browser below its row, and what it holds. */
  let open: { folder: string; listing?: FolderListing; error?: string } | undefined;
  let checking = false;

  const act = async (run: () => Promise<string | undefined>) => {
    try {
      const said = await run();
      if (said) wb.log.add(said, "info", "Auth");
    } catch (e) {
      error(wb, `AWS: ${(e as Error).message}`);
    }
    draw();
  };

  const check = () =>
    act(async () => {
      checking = true;
      draw();
      try {
        await aws.listFolders();
      } finally {
        checking = false;
      }
      return undefined;
    });

  const browse = (folder: string) => {
    open = { folder };
    draw();
    aws.list(folder).then(
      (listing) => {
        if (open?.folder !== folder) return;
        open.listing = listing;
        draw();
      },
      (e) => {
        if (open?.folder !== folder) return;
        open.error = (e as Error).message;
        draw();
      },
    );
  };

  const add = (folder: string) => {
    const source = datasetSource(folder);
    const name = folderName(folder).replace(/\.(ome\.zarr|zarr|zarrvectors|zv|n5)$/i, "");
    const id = wb.store.addDataset({ source, name, kind: "auto" });
    wb.log.add(`Added the dataset “${wb.store.dataset(id)?.name}” from ${folder}.`, "ok");
    closeSheet();
    wb.docks.show("layer");
  };

  const browser = (invited: string) => {
    if (open === undefined || !open.folder.startsWith(invited)) return null;
    const { folder, listing } = open;
    const up = folder === invited ? null : folder.replace(/[^/]+\/$/, "");
    const rows: HTMLElement[] = [];
    if (open.error !== undefined) rows.push(h("p", { class: "note auth-folder-error" }, open.error));
    else if (listing === undefined) rows.push(h("p", { class: "empty" }, "Reading…"));
    else {
      const isDataset = listing.files.some((f) => DATASET_FILES.test(f)) || DATASET.test(folder);
      if (isDataset) rows.push(h("div", { class: "auth-folder-row" }, h("span", { class: "auth-folder-name" }, "This folder is a dataset"), h("button", { class: "btn primary small", type: "button", onclick: () => add(folder) }, "Add")));
      for (const sub of listing.folders) {
        rows.push(
          h(
            "div",
            { class: "auth-folder-row" },
            h("span", { class: "auth-folder-name", title: sub }, `${folderName(sub)}/`),
            DATASET.test(sub) ? h("button", { class: "btn primary small", type: "button", onclick: () => add(sub) }, "Add") : null,
            h("button", { class: "btn outline small", type: "button", onclick: () => browse(sub) }, "Open"),
          ),
        );
      }
      if (listing.folders.length === 0 && !isDataset) rows.push(h("p", { class: "empty" }, listing.files.length === 0 ? "Empty." : `${listing.files.length} files, no dataset.`));
      if (listing.truncated) rows.push(h("p", { class: "note" }, "More entries than are shown."));
    }
    return h(
      "div",
      { class: "auth-folder-browser" },
      h(
        "div",
        { class: "auth-folder-row auth-folder-here" },
        h("span", { class: "auth-folder-name mono", title: folder }, folder.slice(invited.length) || folderName(invited) + "/"),
        up !== null ? h("button", { class: "btn outline small", type: "button", onclick: () => browse(up) }, "Up") : null,
        h("button", { class: "btn outline small", type: "button", onclick: () => ((open = undefined), draw()) }, "Close"),
      ),
      ...rows,
    );
  };

  const draw = () => {
    const status = awsStatus(aws);
    if (status.state === "unconfigured") {
      clear(body, emptyState("The AWS sign-in is not set up for this site.", { label: "Set up…", run: openSetup }));
      return;
    }
    const signedIn = status.state === "signed-in";
    const folders = aws.folders();
    clear(
      body,
      h(
        "div",
        { class: "auth-service auth-aws", "data-service": "aws" },
        h(
          "div",
          { class: "auth-head" },
          h("span", { class: `chip auth-${status.state}` }, statusLabel(status)),
          h("span", { class: "auth-title", title: status.user ?? "" }, status.user ?? "Not signed in"),
        ),
        status.state === "expired" ? h("p", { class: "note" }, status.detail ?? "") : null,
        h(
          "div",
          { class: "auth-actions" },
          signedIn
            ? null
            : h(
                "button",
                { class: "btn primary small", type: "button", title: "Opens the sign-in page of this site's AWS project", onclick: () => void act(async () => `Signed in to AWS as ${await aws.signIn()}.`) },
                status.state === "expired" ? "Sign in again" : "Sign in",
              ),
          signedIn || status.state === "expired"
            ? h("button", { class: "btn outline small", type: "button", onclick: () => void act(async () => ((open = undefined), await aws.signOut(), "Signed out of AWS.")) }, "Sign out")
            : null,
          signedIn ? h("button", { class: "btn outline small", type: "button", disabled: checking, title: "Asks again which folders you are invited to", onclick: () => void check() }, checking ? "Checking…" : "Check") : null,
        ),
        signedIn
          ? h(
              "div",
              { class: "auth-folders" },
              h("p", { class: "field-hint" }, folders.length === 0 ? (checking ? "Asking which folders you are invited to…" : "Not invited to any folder yet: ask the data's owner.") : "Invited to:"),
              ...folders.map((folder) =>
                h(
                  "div",
                  { class: "auth-invited" },
                  h(
                    "div",
                    { class: "auth-folder-row" },
                    h("span", { class: "auth-folder-name mono", title: folder }, folder),
                    h("button", { class: "btn outline small", type: "button", title: "Shows what the folder holds, to add its datasets", onclick: () => browse(folder) }, "Open"),
                  ),
                  browser(folder),
                ),
              ),
            )
          : null,
      ),
    );
  };

  const off = aws.onChanged(draw);
  draw();
  if (aws.state() === "signed-in" && aws.folders().length === 0) void check();
  return { element, dispose: off };
}

export function awsSetupCard(wb: Workbench, aws: AwsSignIn): HTMLDetailsElement {
  const set = aws.configSetting();
  const inputs = CONFIG_FIELDS.map(({ key, label, env }) => {
    const input = h("input", {
      class: "text-input mono",
      placeholder: aws.builtIn[key] ?? env,
      "aria-label": `AWS ${label}`,
      spellcheck: "false",
    }) as HTMLInputElement;
    input.value = set[key] ?? "";
    return { key, label, input };
  });
  const save = () =>
    void aws.setConfig(Object.fromEntries(inputs.map(({ key, input }) => [key, input.value]))).then(
      () => wb.log.add(inputs.every(({ input }) => input.value.trim() === "") ? "The AWS sign-in uses the built-in settings again." : "AWS sign-in settings saved in this browser.", "info", "Auth"),
      (e) => error(wb, `AWS: ${(e as Error).message}`),
    );
  const builtIn = CONFIG_FIELDS.every(({ key }) => (aws.builtIn[key] ?? "") !== "");
  return card(
    "sign-in.aws-setup",
    "AWS sign-in setup",
    {
      attention: !aws.configured(),
      info: "The AWS project this site signs in to: its Cognito user pool, app client and sign-in domain, and the key service that hands out keys for invited folders. tools/aws/setup.sh makes them and prints these settings.",
    },
    ...inputs.map(({ label, input }) => field(label, input)),
    h(
      "p",
      { class: "field-hint" },
      `${builtIn ? "This site has its own built in; any field set here replaces it (empty goes back)." : "None is built in."} The app client's return address must include ${new URL("aws-signed-in.html", location.href).href.replace(/[?#].*$/, "")}. Saving signs out.`,
    ),
    h("div", { class: "row-actions" }, h("button", { class: "btn outline small", type: "button", onclick: save }, "Save")),
  );
}
