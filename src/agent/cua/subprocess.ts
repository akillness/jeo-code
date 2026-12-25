/**
 * Shared abort- and timeout-safe subprocess runner for Computer Use backends.
 * Drains stdout and stderr pipes before exit to prevent full-pipe deadlocks and
 * kills stalled child processes with SIGKILL on timeout or AbortSignal.
 */

export interface CuaSubprocessResult {
  success: boolean;
  stdout: string;
  stderr: string;
  aborted?: boolean;
  timedOut?: boolean;
}

export async function runCuaSubprocess(
  cmd: string[],
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<CuaSubprocessResult> {
  if (opts?.signal?.aborted) {
    return { success: false, stdout: "", stderr: "Aborted before execution.", aborted: true };
  }
  const timeoutMs = opts?.timeoutMs ?? 15_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let aborted = false;
  let timedOut = false;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let resolveAbort!: (res: CuaSubprocessResult) => void;

  const killProc = () => {
    try { proc?.kill("SIGKILL"); } catch { /* ignore */ }
  };
  const abortPromise = new Promise<CuaSubprocessResult>(resolve => {
    resolveAbort = resolve;
  });
  const onAbort = () => {
    aborted = true;
    killProc();
    resolveAbort({ success: false, stdout: "", stderr: "Command aborted.", aborted: true });
  };

  try {
    proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    if (opts?.signal?.aborted) {
      onAbort();
      return await abortPromise;
    }
    opts?.signal?.addEventListener("abort", onAbort, { once: true });

    const donePromise = Promise.all([
      new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
      new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
      proc.exited,
    ]).then(([stdout, stderr, code]) => {
      // Some unit-test Bun.spawn mocks resolve `exited` to `undefined` while setting `proc.exitCode`.
      const exitCode = typeof code === "number" ? code : proc!.exitCode;
      return {
        success: exitCode === 0 && !aborted && !timedOut,
        stdout,
        stderr: timedOut ? `Command timed out after ${timeoutMs}ms.` : aborted ? "Command aborted." : stderr,
        ...(aborted ? { aborted: true } : {}),
        ...(timedOut ? { timedOut: true } : {}),
      };
    });
    donePromise.catch(() => {});

    const racers: Promise<CuaSubprocessResult>[] = [donePromise, abortPromise];
    if (timeoutMs > 0) {
      racers.push(new Promise<CuaSubprocessResult>(resolve => {
        timer = setTimeout(() => {
          timedOut = true;
          killProc();
          resolve({ success: false, stdout: "", stderr: `Command timed out after ${timeoutMs}ms.`, timedOut: true });
        }, timeoutMs);
      }));
    }
    return await Promise.race(racers);
  } catch (err: any) {
    return {
      success: false,
      stdout: "",
      stderr: err?.message || String(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
    opts?.signal?.removeEventListener("abort", onAbort);
  }
}
