import { defineSandbox } from "eve/sandbox";
import { VercelSandbox } from "eve/sandbox/vercel";

// Vercel Sandbox supports the network policy the GitHub channel's checkout
// needs and runs native binaries such as oxfmt.
// Reviews leave nothing running, so stop compute as soon as a session is idle.
export const environment = VercelSandbox.environment({ idleTimeoutMs: 0 });

export default defineSandbox(() => environment.open());
