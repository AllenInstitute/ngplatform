/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_DEFAULT_EXAMPLE?: string;
  /** The Google OAuth client ID for Google sign-in (see docs/guide/signing-in.md). */
  readonly VITE_GOOGLE_CLIENT_ID?: string;
  /** The AWS sign-in (tools/aws/setup.sh prints these; see docs/guide/signing-in.md). */
  readonly VITE_AWS_REGION?: string;
  readonly VITE_AWS_USER_POOL_ID?: string;
  readonly VITE_AWS_CLIENT_ID?: string;
  readonly VITE_AWS_COGNITO_DOMAIN?: string;
  readonly VITE_AWS_KEY_SERVICE_URL?: string;
}

/** CodeMirror from the fork's packages (vite.config.ts): used by src/engine/code_editor/codemirror.ts alone. */
declare module "codemirror-itself/*" {
  const module: unknown;
  export default module;
}
