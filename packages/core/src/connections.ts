/** How this process opens connections to the providers. */

import net from "node:net";

/** The default of newer Node versions (25.6, for example). */
const ATTEMPT_TIMEOUT_MS = 500;

/**
 * Give slow links time to connect. When a server has several addresses, Node
 * gives each one a moment before it tries the next. In older versions and in
 * Electron, that is 250 ms: with a longer round trip, working IPv4 addresses
 * are given up, and if the last address is an unusable IPv6 one, every lookup
 * fails. Call once at startup; a higher value stays.
 */
export function allowSlowConnections(): void {
  if (net.getDefaultAutoSelectFamilyAttemptTimeout() < ATTEMPT_TIMEOUT_MS) {
    net.setDefaultAutoSelectFamilyAttemptTimeout(ATTEMPT_TIMEOUT_MS);
  }
}
