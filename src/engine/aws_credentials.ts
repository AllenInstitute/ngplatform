/**
 * The credentials behind `s3+aws://` (./aws_s3.ts): keys for the invited
 * folder holding a store's bucket and folder, from the AWS sign-in
 * (src/platform/aws_auth.ts), registered on the main thread before the
 * viewer exists, under the key the workers ask for.
 *
 * The sign-in keeps one set of keys per invited folder and renews them; this
 * provider only passes the store's address and any keys S3 refused.  An
 * answer is used for RECHECK_MS before the workers ask again, so a sign-out
 * reaches data already open within seconds.
 */
import { type AwsCredentials, AWS_CREDENTIALS_KEY, type AwsCredentialsParameters, RECHECK_MS } from "./aws_s3.js";
import { registerDefaultCredentialsProvider } from "neuroglancer/unstable/credentials_provider/default_manager.js";
import { CredentialsProvider } from "neuroglancer/unstable/credentials_provider/index.js";
import { StatusMessage } from "neuroglancer/unstable/status.js";

/** What the credentials need of the AWS sign-in. */
export interface AwsKeySource {
  /**
   * Keys for the invited folder holding `url` (`s3://bucket/path/`), waiting
   * for a sign-in if there is none.  `refused`: keys S3 said have expired
   * (`refused: "expired"`), or are just old (`"stale"`), to be replaced.
   * Rejects when this account is not invited to a folder holding `url`.
   */
  keysFor(url: string, signal?: AbortSignal, refused?: AwsCredentials): Promise<AwsCredentials>;
  /** Resolves at the next good sign-in. */
  waitForSignIn(signal?: AbortSignal): Promise<void>;
  /** Signs in (opens Cognito's window); called from a click. */
  signIn(): Promise<unknown>;
  /** Whether a sign-in could be made here at all (the site's AWS settings are set). */
  configured(): boolean;
}

/** What keysFor throws while there is no good sign-in (src/platform/aws_auth.ts). */
function signInNeeded(error: unknown): boolean {
  return (error as Error | undefined)?.name === "AwsSignInNeeded";
}

let generation = 0;

export class AwsCredentialsProvider extends CredentialsProvider<AwsCredentials> {
  readonly url: string;

  constructor(
    private readonly source: AwsKeySource,
    parameters: AwsCredentialsParameters | undefined,
    private readonly now: () => number = Date.now,
  ) {
    super();
    this.url = parameters === undefined ? "" : `s3://${parameters.bucket}/${parameters.path ?? ""}`;
  }

  get = async (
    invalid?: { generation: number; credentials: AwsCredentials },
    options?: { signal?: AbortSignal },
  ): Promise<{ generation: number; credentials: AwsCredentials }> => {
    let keys: AwsCredentials;
    for (;;) {
      try {
        keys = await this.source.keysFor(this.url, options?.signal, invalid?.credentials);
        break;
      } catch (error) {
        if (!signInNeeded(error)) throw error;
        await waitWithStatus(this.source, this.url, options?.signal, (error as Error).message);
      }
    }
    const { refused: _, ...rest } = keys;
    return { generation: ++generation, credentials: { ...rest, checkAfter: this.now() + RECHECK_MS } };
  };
}

/** One status line however many requests wait. */
let waiting: { status: StatusMessage; users: number } | undefined;

async function waitWithStatus(source: AwsKeySource, url: string, signal: AbortSignal | undefined, why: string) {
  if (waiting === undefined) {
    const status = new StatusMessage();
    const say = (text: string) => {
      status.setText(text);
      if (!source.configured()) return;
      const button = document.createElement("button");
      button.textContent = "Sign in to AWS";
      button.addEventListener("click", () => {
        source.signIn().catch((e) => say(`AWS sign-in failed: ${(e as Error).message} `));
      });
      status.element.append(button);
    };
    say(`${why} Data from S3 (${url.replace(/^s3:/, "s3+aws:")}…) waits for the AWS sign-in (Settings → Sign-in). `);
    waiting = { status, users: 0 };
  }
  const entry = waiting;
  entry.users++;
  try {
    await source.waitForSignIn(signal);
  } finally {
    if (--entry.users === 0) {
      entry.status.dispose();
      if (waiting === entry) waiting = undefined;
    }
  }
}

export function registerAwsCredentials(source: AwsKeySource): void {
  registerDefaultCredentialsProvider(AWS_CREDENTIALS_KEY, (parameters: AwsCredentialsParameters | undefined) => new AwsCredentialsProvider(source, parameters));
}
