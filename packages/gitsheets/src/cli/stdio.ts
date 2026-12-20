// The binary's stdout and stderr (specs/api/cli.md "Output and exit").

import process from 'node:process';

/**
 * A reader that closes early (`git sheet query places | head`) is not an
 * error. Node reports a write to a closed pipe as an `EPIPE` `'error'` event
 * on the stream, which, unhandled, ends the process with a stack trace and
 * exit 1 — in the middle of a write command's transaction, too. With this
 * listener the output the reader did not take is dropped (the stream is
 * destroyed, and later writes to it go nowhere), the command runs to its end,
 * and the exit code is its own. Any other stream error is rethrown as before.
 *
 * For the binary only: `main` is also run in-process by tests and embedders,
 * whose streams are theirs.
 */
export function dropOutputOnClosedPipe(
  streams: readonly NodeJS.WritableStream[] = [process.stdout, process.stderr],
): void {
  for (const stream of streams) {
    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE') return;
      throw err;
    });
  }
}
