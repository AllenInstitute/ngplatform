/**
 * The credentials behind `middleauth+https://`, in place of Neuroglancer's
 * own provider, which keeps each server's token in localStorage, for good,
 * where every site at the app's address could read it.  This one takes the
 * tokens kept for the visit (src/platform/auth.ts), and otherwise does as
 * Neuroglancer's: a token is used until a server refuses it, then the status
 * line asks to sign in.
 *
 * It is registered on the main thread before the viewer exists, under
 * Neuroglancer's key.  Neuroglancer's provider for a data server
 * (`middleauthapp`) is left as it is: it asks this one for the token of that
 * server's sign-in server, and still uses it only when the sign-in server
 * lists the data server.
 */
import { registerDefaultCredentialsProvider } from "neuroglancer/unstable/credentials_provider/default_manager.js";
import { CredentialsProvider, makeCredentialsGetter } from "neuroglancer/unstable/credentials_provider/index.js";
import { getCredentialsWithStatus } from "neuroglancer/unstable/credentials_provider/interactive_credentials_provider.js";

/** A middleauth server's token, as Neuroglancer's middleauth reads it. */
export interface MiddleAuthToken {
  tokenType: string;
  accessToken: string;
  /** The sign-in server, and the data servers it lists. */
  url: string;
  appUrls: string[];
}

/** What the credentials need of the middleauth sign-ins. */
export interface MiddleAuthTokens {
  /** The token kept this visit for a sign-in server, if any. */
  token(server: string): MiddleAuthToken | undefined;
  /** Signs in through the server's window and keeps its token; called from a click. */
  signIn(server: string, signal?: AbortSignal): Promise<MiddleAuthToken>;
}

export class VisitMiddleAuthProvider extends CredentialsProvider<MiddleAuthToken> {
  /** The token last handed out: asked again, a server refused it. */
  private given: string | undefined;

  constructor(
    private readonly tokens: MiddleAuthTokens,
    private readonly server: string,
  ) {
    super();
  }

  get = makeCredentialsGetter(async (options: { signal: AbortSignal }) => {
    const kept = this.tokens.token(this.server);
    const token =
      kept !== undefined && kept.accessToken !== this.given
        ? kept
        : await getCredentialsWithStatus(
            {
              description: `middleauth server ${this.server}`,
              requestDescription: "login",
              get: (signal) => this.tokens.signIn(this.server, signal),
            },
            options.signal,
          );
    this.given = token.accessToken;
    return token;
  });
}

export function registerMiddleauthCredentials(tokens: MiddleAuthTokens): void {
  registerDefaultCredentialsProvider("middleauth", (server: string) => new VisitMiddleAuthProvider(tokens, server));
}
