/**
 * Neuroglancer as it is, without the platform around it, but able to read
 * the formats of the data type plugins (zarr-vectors). "Open in Neuroglancer"
 * opens a scene here when it uses such a format; other scenes open in
 * Google's public Neuroglancer.  It reads gs+google:// too, by the app's
 * sign-in rules.  Sign-ins are each tab's own (src/sdk/visit_storage.ts), so
 * this page asks for its own when its data needs one.
 */
import { setupDefaultViewer } from "neuroglancer/unstable/ui/default_viewer_setup.js";
import "./engine/neuroglancer.js";
import { registerAwsCredentials } from "./engine/aws_credentials.js";
import { registerGoogleCredentials } from "./engine/google_credentials.js";
import { registerMiddleauthCredentials } from "./engine/middleauth_credentials.js";
import { loadDataTypePlugins } from "./engine/plugins.js";
import { browserAuthEnvironment, middleauthTokens } from "./platform/auth.js";
import { AwsSignIn, browserAwsEnvironment, builtInAwsConfig } from "./platform/aws_auth.js";
import { browserGoogleEnvironment, GoogleSignIn, googleTokens } from "./platform/google_auth.js";
import { forgetSavedSignIns } from "./platform/saved_sign_ins.js";
import { SignInRules } from "./platform/sign_in_rules.js";
import { CATALOGUE } from "../plugins/index.js";

// Sign-ins an earlier version kept between visits.
forgetSavedSignIns();
// A plugin that fails to load is left out; Neuroglancer opens without its format.
const failed = await loadDataTypePlugins(
  CATALOGUE.filter((e) => e.neuroglancer !== undefined).map((e) => ({ id: e.manifest.id, neuroglancer: e.neuroglancer! })),
);
for (const [id, error] of failed) console.error(`${id} could not load:`, error);
const googleEnvironment = browserGoogleEnvironment();
registerGoogleCredentials(
  googleTokens(new GoogleSignIn(googleEnvironment, import.meta.env.VITE_GOOGLE_CLIENT_ID), new SignInRules(localStorage, googleEnvironment.onStorage)),
);
registerAwsCredentials(new AwsSignIn(browserAwsEnvironment(), builtInAwsConfig()));
registerMiddleauthCredentials(middleauthTokens(browserAuthEnvironment()));
setupDefaultViewer();
