/**
 * What every panel and sheet is handed: the platform's services.  Panels
 * change the workspace through `store` and run actions through `commands`;
 * only the engine adapter touches Neuroglancer.
 */
import type { CommandRegistry } from "../core/commands.js";
import type { KeybindingTable } from "../core/keybindings.js";
import type { FragmentParser } from "../core/state_io.js";
import type { ContextKeys } from "../core/when.js";
import type { Engine } from "../engine/engine.js";
import type { AuthRegistry } from "../platform/auth.js";
import type { AwsSignIn } from "../platform/aws_auth.js";
import type { GoogleSignIn } from "../platform/google_auth.js";
import type { SignInRules } from "../platform/sign_in_rules.js";
import type { ImageProblems } from "../platform/image_problems.js";
import type { ImageUnits } from "../platform/image_units.js";
import type { JobService } from "../platform/jobs.js";
import type { HostList } from "../platform/hosts.js";
import type { RunnerService } from "../platform/runner.js";
import type { ComputedImages } from "../virtual/computed.js";
import type { LocalData } from "../virtual/local_data.js";
import type { PluginHost } from "../platform/plugin_host.js";
import type { ExampleRegistry, OpenHandlerRegistry } from "../platform/registries.js";
import type { ServiceRegistry } from "../platform/services.js";
import type { Manifest } from "../sdk/types.js";
import type { WorkspaceStore } from "../platform/workspace_store.js";
import type { ActivityLog } from "./panels/activity.js";
import type { DockManager } from "./docks.js";
import type { PluginOffers } from "./plugin_offers.js";
import type { CatalogueEntry } from "../../plugins/index.js";

export interface Workbench {
  engine: Engine;
  store: WorkspaceStore;
  /** The units of images whose files state none. */
  units: ImageUnits;
  /** What is wrong with the images that are open, and how each is to be read. */
  data: ImageProblems;
  /** Opens the sheet of an image's data: what is wrong with it, and how it is read. */
  showData(source: string): void;
  commands: CommandRegistry;
  keybindings: KeybindingTable;
  context: ContextKeys;
  docks: DockManager;
  examples: ExampleRegistry;
  openHandlers: OpenHandlerRegistry;
  jobs: JobService;
  /** The runner on this computer (Python jobs the app starts and watches), when paired. */
  runner: RunnerService;
  /** Every computer with a paired runner: This computer (`runner`) and others reached through an SSH tunnel. */
  hosts: HostList;
  services: ServiceRegistry;
  /** The sign-in methods (Settings › Sign-in's). */
  auth: AuthRegistry;
  /** The Google accounts signed in in this tab. */
  google: GoogleSignIn;
  /** The AWS sign-in of this tab (none when the app was built without one, as in tests). */
  aws?: AwsSignIn;
  /** This browser's sign-in rules: which sign-in (and Google account) reads which bucket or server. */
  rules: SignInRules;
  plugins: PluginHost;
  /**
   * Which plugins are on, and switching them: a tool plugin switches on at
   * once; a data type plugin, or switching off, reloads the page.
   */
  pluginSwitches: {
    catalogue: CatalogueEntry[];
    manifests: Manifest[];
    enabled: Set<string>;
    blocked: Map<string, string[]>;
    /** On for this tab only: an example switched them on. */
    thisTab: Set<string>;
    toggle(id: string, on: boolean): Promise<void>;
    /** Keeps a plugin on for this tab on in this browser. */
    keep(id: string): void;
    onChange(listener: () => void): () => void;
  };
  /** Offers of the plugins that are off, from the data opened. */
  offers: PluginOffers;
  log: ActivityLog;
  /** Data on this computer, served to the viewer (see src/virtual/local_data.ts). */
  localData: LocalData;
  /** Images computed as they are viewed, by chunkmirage's engine (see src/virtual/computed.ts). */
  computed: ComputedImages;
  parseFragment: FragmentParser;
  framed: boolean;
  /** Runs a command, reporting a failure in the log and a toast. */
  run(id: string, args?: unknown): void;
}
