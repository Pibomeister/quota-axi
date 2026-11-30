import { spawn, type ChildProcess } from "node:child_process";
import { findCommandPath } from "../lib/process.js";
import type { SourceAttempt } from "../types.js";

/**
 * Delegated credential refresh.
 *
 * quota-axi never mints or rotates an OAuth credential itself, and never
 * performs a refresh-token exchange over HTTP. The reason is empirical: the
 * refresh tokens behind these stores rotate on use. Refreshing `~/.codex/auth.json`
 * out of band was observed to replace both the access token and the refresh
 * token, which would leave the vendor's own copy holding a spent refresh token
 * and force the user to sign in again. A quota reader must never be able to
 * sign a user out of the harness it is measuring.
 *
 * So only when the same stored access token is expired, has a refresh token
 * beside it, and is empirically rejected, quota-axi runs the vendor's own
 * smallest non-interactive command - the one that already owns rotation and
 * already owns the credential store - and then re-reads the refreshed access
 * token from the store the vendor just rewrote. quota-axi
 * reads the result; the vendor performs the rotation.
 *
 * The delegate contract, enforced here:
 *
 * - fixed argv resolved through `PATH` (or an absolute provider override).
 *   Delegates are declared in code, never assembled from provider responses,
 *   configuration, or user input, and never run through a shell. Deliberately
 *   shell-free resolution means a PATH-resolved Windows `.cmd` or `.bat` shim
 *   cannot run; that delegated attempt fails and the provider falls back to
 *   its existing read-only report and advice. The no-shell guarantee is never
 *   weakened to work around this accepted platform degradation.
 * - no interactive surface: stdin is ignored unless fixed, code-declared RPC
 *   frames drive a non-interactive bridge. No terminal input is forwarded.
 *   `TERM=dumb` and the vendor's documented browser opt-outs are forced.
 * - a bounded wall-clock budget that quota-axi waits out but never enforces
 *   with a signal. The delegated command is the vendor performing a single-use
 *   OAuth refresh-token exchange against its own credential store; killing it
 *   part way through can leave that store holding a spent token, which is the
 *   very sign-out this whole design exists to avoid. So the budget bounds how
 *   long quota-axi waits, not how long the vendor may run: on expiry quota-axi
 *   detaches and reports the refresh as unconfirmed, and the caller falls back
 *   to a read-only report rather than pretending the run either succeeded or
 *   definitively failed. The child is spawned in its own process group for the
 *   same reason, so a Ctrl+C aimed at quota-axi (a live `--tui`, most of all)
 *   cannot land on a vendor mid-exchange either.
 * - output is ignored unless fixed RPC frames require matching response ids,
 *   or a declared loopback server mode requires the child's one ready line.
 *   The RPC reader discards response bodies and never extracts credentials;
 *   refreshed credentials come only from re-reading the vendor's own store.
 *   The loopback reader keeps only the server's loopback `origin` and its
 *   run-scoped bearer `token` - a session nonce for the server the child just
 *   started, never a provider credential - uses it solely against that
 *   loopback origin, and never logs, reports, or caches it.
 *   After timeout the unreferenced pipes keep draining while quota-axi runs,
 *   so a late response can still advance the sequence and close stdin.
 * - at most one delegated refresh per credential source per quota read, which
 *   each caller enforces by delegating only on its single recovery path. It is
 *   deliberately per read rather than per process, so a long-running `--tui`
 *   still recovers from a session that expires while it is up.
 *
 * Only providers whose vendor CLI has an established non-interactive rotation
 * command get a delegate. Providers without one stay read-only and keep their
 * existing honest advice.
 */

export type RefreshDelegateRpcRequest = {
  id: string;
  method: "GET" | "POST";
  path: string;
};

export type RefreshDelegateLoopbackRequest = {
  method: "GET" | "POST";
  path: string;
};

export type RefreshDelegate = {
  /** Attempt name recorded in `attempts` and `sourcesTried`. */
  source: string;
  /** Bare command resolved through `PATH`, or an absolute executable path. */
  command: string;
  /** Fixed non-interactive argv. Never built from untrusted input. */
  args: readonly string[];
  /** Wall-clock budget for how long quota-axi waits for the delegated run. */
  waitBudgetMs: number;
  /** Extra environment forced onto the child, merged last. */
  env?: Readonly<Record<string, string>>;
  /**
   * Optional fixed, code-declared JSONL `http.req` frames for a non-interactive
   * stdio daemon bridge (`kimi server ensure-daemon`). Sent sequentially as
   * each matching `http.res` frame arrives; response bodies are discarded by a
   * key-allowlist JSON reviver and never retained or parsed for credentials.
   * Mutually exclusive with `loopbackRequests`.
   */
  stdioRpcRequests?: readonly RefreshDelegateRpcRequest[];
  /**
   * Optional fixed, code-declared requests for the vendor's own loopback
   * server mode (`kimi server --json --port 0`), used where the stdio daemon
   * bridge cannot run - on Windows the daemon's AF_UNIX socket listen can be
   * refused machine-wide, and the vendor only reports that failure after
   * ~30s, past any reasonable wait budget. The child prints one JSON ready
   * line carrying its loopback `origin` and a run-scoped bearer `token`;
   * quota-axi sends these requests to that origin in order and discards every
   * response body. The token only ever authenticates quota-axi to the server
   * the child itself started: it is held in memory for the run, never logged,
   * reported, cached, or sent to any non-loopback origin.
   * Mutually exclusive with `stdioRpcRequests`.
   */
  loopbackRequests?: readonly RefreshDelegateLoopbackRequest[];
};

export type DelegatedRefreshRun =
  /** The vendor command completed; `exitCode` is diagnostic, not a verdict. */
  | { status: "ran"; exitCode: number | null }
  /** The vendor CLI is not installed, so there is nothing to delegate to. */
  | { status: "unavailable"; error: string }
  /** The command could not be started. */
  | { status: "failed"; error: string }
  /**
   * The vendor outran quota-axi's wait and was left running. Nothing is known
   * about the store it owns: it may have been rewritten, may be mid-exchange,
   * or may never finish. Callers must not read this as success or as a
   * definitive credential verdict.
   */
  | { status: "unconfirmed"; error: string };

export const REFRESH_COMMAND_NOT_FOUND = "refresh_command_not_found";
export const REFRESH_SPAWN_FAILED = "refresh_spawn_failed";
export const REFRESH_TIMED_OUT = "refresh_timed_out";
export const REFRESH_EXIT_STATUS = "refresh_exit_status";
/** A live vendor process already owns refreshing its own credential store. */
export const REFRESH_LIVE_VENDOR_PROCESS = "refresh_live_vendor_process";
/** quota-axi could not tell whether the vendor is already running. */
export const REFRESH_VENDOR_UNKNOWN = "refresh_vendor_processes_unknown";

/**
 * Environment forced onto every delegated run. `NO_COLOR` and `TERM=dumb` keep
 * vendor output plain, and the remaining entries are the vendors' own opt-outs
 * for opening a browser. Combined with ignored stdin or fixed RPC frames,
 * this keeps the delegate non-interactive, never a sign-in flow.
 */
const NON_INTERACTIVE_ENV: Readonly<Record<string, string>> = {
  NO_COLOR: "1",
  TERM: "dumb",
  NO_BROWSER: "1",
  NO_OPEN_BROWSER: "1",
};

export async function runRefreshDelegate(
  delegate: RefreshDelegate,
): Promise<DelegatedRefreshRun> {
  const executable = await findCommandPath(delegate.command);
  if (!executable) {
    return { status: "unavailable", error: REFRESH_COMMAND_NOT_FOUND };
  }
  return new Promise<DelegatedRefreshRun>((resolve) => {
    const rpcRequests = delegate.stdioRpcRequests;
    const useStdioRpc = Boolean(rpcRequests && rpcRequests.length > 0);
    const loopbackRequests = delegate.loopbackRequests;
    const useLoopback = Boolean(
      !useStdioRpc && loopbackRequests && loopbackRequests.length > 0,
    );
    const deadline = Date.now() + delegate.waitBudgetMs;
    let child: ChildProcess;
    try {
      child = spawn(executable, [...delegate.args], {
        // Without fixed RPC frames, give the child no stdin (so a vendor TUI
        // or prompt exits instead of hanging) and no pipes. When fixed JSONL
        // RPC frames are declared, pipe only stdin/stdout and discard response
        // bodies through a key-allowlist reviver so vendor output is never a
        // credential source. A loopback server child needs stdout only: its
        // one ready line names the origin and run-scoped token for the fixed
        // requests, and its stdin stays ignored.
        stdio: useStdioRpc
          ? ["pipe", "pipe", "ignore"]
          : useLoopback
            ? ["ignore", "pipe", "ignore"]
            : ["ignore", "ignore", "ignore"],
        // Its own process group, so a signal sent to quota-axi's group - the
        // Ctrl+C that quits a live `--tui` - cannot interrupt a token exchange.
        detached: true,
        env: { ...process.env, ...NON_INTERACTIVE_ENV, ...delegate.env },
      });
    } catch {
      resolve({ status: "failed", error: REFRESH_SPAWN_FAILED });
      return;
    }

    let settled = false;
    const settle = (run: DelegatedRefreshRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(run);
    };
    const timer = setTimeout(() => {
      // Deliberately no signal. The vendor may be part way through a
      // single-use refresh-token exchange, and quota-axi is a reader: it stops
      // waiting and lets the process that owns the store finish on its own.
      (
        child.stdin as (NodeJS.WritableStream & { unref?: () => void }) | null
      )?.unref?.();
      (
        child.stdout as (NodeJS.ReadableStream & { unref?: () => void }) | null
      )?.unref?.();
      // A loopback server whose ready line has not been accepted by now gets no shutdown request from a one-shot run.
      child.unref();
      settle({ status: "unconfirmed", error: REFRESH_TIMED_OUT });
    }, delegate.waitBudgetMs);

    if (useStdioRpc && rpcRequests) {
      driveStdioRpcSequence(child, rpcRequests);
    } else if (useLoopback && loopbackRequests) {
      driveLoopbackSequence(child, loopbackRequests, deadline);
    }

    child.on("error", () =>
      settle({ status: "failed", error: REFRESH_SPAWN_FAILED }),
    );
    child.on("close", (exitCode) => settle({ status: "ran", exitCode }));
  });
}

const RPC_LINE_LIMIT_BYTES = 64 * 1024;

function driveStdioRpcSequence(
  child: ChildProcess,
  requests: readonly RefreshDelegateRpcRequest[],
): void {
  const stdin = child.stdin;
  const stdout = child.stdout;
  if (!stdin || !stdout) return;

  stdin.on("error", () => {
    // An early child exit closes stdin; `close` settles the run.
  });
  stdout.on("error", () => {});

  let step = 0;
  const sendCurrent = () => {
    const request = requests[step];
    if (!request || stdin.destroyed || !stdin.writable) return;
    try {
      stdin.write(
        `${JSON.stringify({
          type: "http.req",
          id: request.id,
          method: request.method,
          path: request.path,
          headers: { host: "127.0.0.1" },
        })}\n`,
      );
    } catch {
      // Settled by child `close`.
    }
  };

  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const expectedId = requests[step]?.id;
    if (!expectedId) return;
    let envelope: { type?: unknown; id?: unknown } | undefined;
    try {
      envelope = JSON.parse(trimmed, (key, value) =>
        key === "" || key === "type" || key === "id" ? value : undefined,
      ) as { type?: unknown; id?: unknown };
    } catch {
      return;
    }
    if (envelope?.type !== "http.res" || envelope.id !== expectedId) return;
    step += 1;
    if (step < requests.length) {
      sendCurrent();
      return;
    }
    try {
      stdin.end();
    } catch {
      // Settled by child `close`.
    }
  };

  readCappedLines(stdout, handleLine);

  sendCurrent();
}

/**
 * Drive the vendor's loopback server mode: wait for the child's one JSON
 * ready line, then replay the declared requests against the loopback origin
 * it names. Any HTTP response - any status - advances the sequence, exactly
 * as any matching `http.res` envelope does on the stdio bridge, and a request
 * that fails outright still advances it, so the vendor's own cleanup request
 * (the shutdown) is always attempted; response bodies are cancelled unread.
 * Every request but the last is aborted at the wait budget's deadline, and the
 * last gets at least `LOOPBACK_CLEANUP_TIMEOUT_MS`, so no request outlives the
 * budget by more than that. The child's `close` or the wait budget settles
 * the run.
 */
function driveLoopbackSequence(
  child: ChildProcess,
  requests: readonly RefreshDelegateLoopbackRequest[],
  deadline: number,
): void {
  const stdout = child.stdout;
  if (!stdout) return;
  stdout.on("error", () => {});

  let started = false;
  const handleLine = (line: string) => {
    if (started) return;
    const trimmed = line.trim();
    if (!trimmed) return;
    let envelope: { origin?: unknown; token?: unknown } | undefined;
    try {
      envelope = JSON.parse(trimmed, (key, value) =>
        key === "" || key === "origin" || key === "token" ? value : undefined,
      ) as { origin?: unknown; token?: unknown };
    } catch {
      return;
    }
    if (
      typeof envelope?.origin !== "string" ||
      typeof envelope.token !== "string" ||
      envelope.token.length === 0 ||
      !isLoopbackHttpOrigin(envelope.origin)
    ) {
      return;
    }
    started = true;
    void sendLoopbackRequests(
      { origin: envelope.origin, token: envelope.token },
      requests,
      deadline,
    );
  };

  readCappedLines(stdout, handleLine);
}

/**
 * The run-scoped bearer token may only ever go to the server that printed it.
 * A ready line naming anything but a loopback HTTP origin is not the vendor's
 * server mode, so nothing is sent and the run settles on `close` or timeout.
 */
function isLoopbackHttpOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return url.protocol === "http:" && url.hostname === "127.0.0.1";
}

const LOOPBACK_CLEANUP_TIMEOUT_MS = 2_000;

async function sendLoopbackRequests(
  ready: { origin: string; token: string },
  requests: readonly RefreshDelegateLoopbackRequest[],
  deadline: number,
): Promise<void> {
  const base = ready.origin.endsWith("/")
    ? ready.origin.slice(0, -1)
    : ready.origin;
  for (const [index, request] of requests.entries()) {
    const remainingMs = Math.max(0, deadline - Date.now());
    const timeoutMs =
      index === requests.length - 1
        ? Math.max(remainingMs, LOOPBACK_CLEANUP_TIMEOUT_MS)
        : remainingMs;
    try {
      // Direct fetch on purpose: the shared provider transport honours proxy
      // environment variables, and a proxied loopback call would carry the
      // run-scoped token off this machine.
      const response = await fetch(`${base}${request.path}`, {
        method: request.method,
        headers: { authorization: `Bearer ${ready.token}` },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      await response.body?.cancel().catch(() => undefined);
    } catch {
      // A failed request never stops the sequence: the requests after it are
      // the vendor's own cleanup (the shutdown), and a server that failed to
      // answer one call may still answer the next. `close` or the wait budget
      // settles the run either way, and a request aborted at the deadline
      // still lets the shutdown reach the server, without signalling the vendor.
      continue;
    }
  }
}

/**
 * Emit each stdout line under the shared size cap. An oversized line is
 * dropped whole; the reader keeps going so a late well-formed line can still
 * arrive.
 */
function readCappedLines(
  stdout: NodeJS.ReadableStream,
  onLine: (line: string) => void,
): void {
  let buffer = "";
  let droppingOversizedLine = false;
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
    let remaining = chunk;
    while (remaining.length > 0) {
      const newlineIndex = remaining.indexOf("\n");
      if (newlineIndex === -1) {
        if (droppingOversizedLine) return;
        if (buffer.length + remaining.length > RPC_LINE_LIMIT_BYTES) {
          buffer = "";
          droppingOversizedLine = true;
          return;
        }
        buffer += remaining;
        return;
      }
      const segment = remaining.slice(0, newlineIndex);
      remaining = remaining.slice(newlineIndex + 1);
      if (droppingOversizedLine) {
        droppingOversizedLine = false;
        continue;
      }
      if (buffer.length + segment.length > RPC_LINE_LIMIT_BYTES) {
        buffer = "";
        continue;
      }
      const line = buffer + segment;
      buffer = "";
      onLine(line);
    }
  });
}

/**
 * Run a delegate and re-read the vendor store it owns.
 *
 * The re-read happens whenever the command actually ran, including on a
 * non-zero exit: a vendor CLI can rotate its token and still exit non-zero for
 * an unrelated reason, and the re-read plus the caller's own retry is what
 * decides the outcome. The attempt record stays diagnostic.
 */
export async function delegateCredentialRefresh<S>(args: {
  delegate: RefreshDelegate;
  reread: () => S | Promise<S>;
}): Promise<{ attempt: SourceAttempt; state?: S }> {
  const run = await runRefreshDelegate(args.delegate);
  const attempt = refreshDelegateAttempt(args.delegate, run);
  if (run.status !== "ran") return { attempt };
  return { attempt, state: await args.reread() };
}

export function refreshDelegateAttempt(
  delegate: RefreshDelegate,
  run: DelegatedRefreshRun,
): SourceAttempt {
  if (run.status === "unavailable") {
    return { source: delegate.source, status: "skipped", error: run.error };
  }
  if (run.status === "failed" || run.status === "unconfirmed") {
    return {
      source: delegate.source,
      status: "failed",
      error: run.error,
      degraded: false,
    };
  }
  if (run.exitCode === 0) return { source: delegate.source, status: "success" };
  return {
    source: delegate.source,
    status: "failed",
    error: REFRESH_EXIT_STATUS,
    degraded: false,
  };
}
