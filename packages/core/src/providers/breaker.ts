/**
 * Stops a provider client from waiting out a dead connection file by file.
 *
 * Only transport failures count (timeout, DNS, refused, reset, no network).
 * Any HTTP response, a 429 or 500 included, proves the server is reachable.
 *
 * Until an outage has lasted `openAfterMs`, nothing changes: every request
 * is sent and fails or succeeds on its own, so a shorter drop costs exactly
 * the files it would have cost anyway. After that the breaker is open and
 * requests fail at once with the last transport error, except that one at a
 * time is let through to test the connection. A success closes it.
 *
 * One breaker belongs to one client, which lives for one run.
 */

import type { FetchFn } from "./base";

export interface ConnectionBreakerOptions {
  /** Outage length that opens the breaker, in milliseconds (default 90,000). */
  openAfterMs?: number;
  /** Wait between tests of the connection while open, in milliseconds (default 5,000). */
  probeIntervalMs?: number;
}

export const DEFAULT_OPEN_AFTER_MS = 90_000;
export const DEFAULT_PROBE_INTERVAL_MS = 5_000;

export class ConnectionBreaker {
  private readonly openAfterMs: number;
  private readonly probeIntervalMs: number;
  /** When the outage began (epoch ms): the start of its first failed request. */
  private downSince: number | undefined;
  private lastFailureAt = 0;
  private lastSuccessAt = 0;
  private lastError: unknown;
  private open = false;
  private probing = false;

  constructor(options: ConnectionBreakerOptions = {}) {
    this.openAfterMs = options.openAfterMs ?? DEFAULT_OPEN_AFTER_MS;
    this.probeIntervalMs = options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
  }

  /** `fetchFn` behind this breaker. */
  wrap(fetchFn: FetchFn): FetchFn {
    return (input, init) => this.run(() => fetchFn(input, init));
  }

  private async run(send: () => Promise<Response>): Promise<Response> {
    const startedAt = Date.now();
    const probe = this.open;
    if (probe) {
      // The others do not wait for the test's verdict: it can take a whole
      // timeout, and the outage is already long.
      if (this.probing || startedAt - this.lastFailureAt < this.probeIntervalMs) throw this.lastError;
      this.probing = true;
    }
    try {
      const { response, bodyError } = await withBody(await send());
      if (bodyError === undefined) this.succeeded();
      else if (!isCancellation(bodyError)) this.failed(startedAt, bodyError);
      return response;
    } catch (error) {
      if (!isCancellation(error)) this.failed(startedAt, error);
      throw error;
    } finally {
      if (probe) this.probing = false;
    }
  }

  private succeeded(): void {
    this.open = false;
    this.downSince = undefined;
    this.lastSuccessAt = Date.now();
  }

  private failed(startedAt: number, error: unknown): void {
    const now = Date.now();
    // Time in which nothing was tried is not evidence of an outage: a user
    // thinking about a question, or a computer that slept through a request.
    const idle = startedAt - this.lastFailureAt > this.openAfterMs / 2;
    const slept = now - startedAt > this.openAfterMs;
    if (this.downSince === undefined || idle || slept) {
      this.downSince = slept ? now : Math.max(startedAt, this.lastSuccessAt);
    }
    this.lastFailureAt = now;
    this.lastError = error;
    // Measured between request starts: a request sent this long after the
    // outage began failed too, however long each one takes to fail.
    if (startedAt - this.downSince >= this.openAfterMs) this.open = true;
  }
}

/** An aborted request says nothing about the connection (a timeout is a `TimeoutError`). */
function isCancellation(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * The response with its body already read, so a connection that dies after
 * the headers is noticed here. The caller then meets the same error when it
 * reads the body. An error response is passed on unread: its status is the
 * answer.
 */
async function withBody(response: Response): Promise<{ response: Response; bodyError?: unknown }> {
  if (!response.ok || response.body === null) return { response };
  const { status, statusText, headers } = response;
  const init = { status, statusText, headers };
  try {
    return { response: new Response(await response.arrayBuffer(), init) };
  } catch (error) {
    const broken = new ReadableStream({ start: (controller) => controller.error(error) });
    return { response: new Response(broken, init), bodyError: error };
  }
}
