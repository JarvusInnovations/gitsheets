/** Read stdin to the end as raw bytes (empty when it is a TTY or disabled). */
export async function readStdinBytes(): Promise<Buffer> {
  if (process.stdin.isTTY) return Buffer.alloc(0);
  if (process.env['GITSHEETS_AXI_NO_STDIN'] === '1') return Buffer.alloc(0);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
    process.stdin.on('error', reject);
  });
}

/**
 * Read all of process.stdin to a string. Resolves to '' if stdin is a TTY
 * (interactive — nothing to read) or when the GITSHEETS_AXI_NO_STDIN env is
 * set (test-mode opt-out to avoid hangs in in-process test runners).
 */
export async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  if (process.env['GITSHEETS_AXI_NO_STDIN'] === '1') return '';
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}
