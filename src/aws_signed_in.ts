/**
 * The page Cognito's sign-in returns to (src/platform/aws_auth.ts): it
 * hands the code to the app that opened the window, on this origin only,
 * and closes.  It goes both ways, since Cognito's pages may cut the window
 * off from its opener: a message to the opener, and a BroadcastChannel.
 */
import { RETURN_CHANNEL, RETURN_MESSAGE } from "./platform/aws_return.js";

const query = new URLSearchParams(location.search);
const message = {
  type: RETURN_MESSAGE,
  code: query.get("code") ?? undefined,
  state: query.get("state") ?? undefined,
  error: query.get("error") ?? undefined,
  error_description: query.get("error_description") ?? undefined,
};
// The code is not left in the address bar or the history.
history.replaceState(null, "", location.pathname);
try {
  window.opener?.postMessage(message, location.origin);
} catch {
  // No opener to reach: the channel below does it.
}
const channel = new BroadcastChannel(RETURN_CHANNEL);
channel.postMessage(message);
channel.close();
document.getElementById("said")!.textContent =
  message.error === undefined ? "Signed in: this window can be closed." : `Sign-in failed: ${message.error_description ?? message.error}`;
if (message.error === undefined) setTimeout(() => window.close(), 300);
