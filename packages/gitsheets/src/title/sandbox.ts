// The page's side of the sandbox that runs title expressions in a browser
// (./frame.ts is the other side; specs/behaviors/titles.md "In a browser").
// Everything that comes back is checked here: an answer is a list of texts or
// it is nothing.

import { FRAME_SCRIPT_HASH, SANDBOX_FRAME_HTML } from './frame.js';
import type { ExpressionText } from './template.js';
import type { SandboxFailure, SandboxOptions } from './types.js';

/** What the expressions asked for gave for one record, or why there is no answer. */
export type Outcome = readonly ExpressionText[] | SandboxFailure;

/** The longest text taken from an expression, in UTF-16 units. */
const TEXT_LIMIT = 10_000;
/** After this many records in a row run out of time, the rest of the call is not tried. */
const TIMEOUTS_IN_A_ROW = 3;
/** Beyond the time limit: for a batch to be read before its first record starts. */
const BEGIN_MS = 2_000;
/** Answers already on their way when the time is up still count. */
const GRACE_MS = 25;

const LATE = Symbol('late');

// The little of the DOM used here; the package's types are Node's otherwise.
interface Frame {
  srcdoc: string;
  src: string;
  hidden: boolean;
  title: string;
  readonly style: { display: string };
  readonly contentWindow: { postMessage(message: unknown, origin: string, transfer: unknown[]): void } | null;
  setAttribute(name: string, value: string): void;
  addEventListener(type: 'load', listener: () => void): void;
  remove(): void;
}
interface Port {
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  postMessage(message: unknown, transfer?: unknown[]): void;
  close(): void;
}
interface Page {
  readonly document?: {
    createElement(name: 'iframe'): Frame;
    readonly body: { append(node: Frame): void } | null;
    readonly documentElement: { append(node: Frame): void };
  };
  readonly MessageChannel: new () => { readonly port1: Port; readonly port2: Port };
}

/** The messages that arrive on a port, one at a time. */
class Inbox {
  readonly #port: Port;
  readonly #waiting: unknown[] = [];
  #wake: ((message: unknown) => void) | undefined;
  #closed = false;

  constructor(port: Port) {
    this.#port = port;
    port.onmessage = ({ data }) => {
      const wake = this.#wake;
      this.#wake = undefined;
      if (wake) wake(data);
      else this.#waiting.push(data);
    };
  }

  /** The next message, or {@link LATE} when none comes within `ms`. */
  async next(ms: number): Promise<unknown> {
    if (this.#waiting.length > 0) return this.#waiting.shift();
    if (this.#closed) return LATE;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const message = await new Promise<unknown>((resolve) => {
      this.#wake = resolve;
      const late = (): void => resolve(LATE);
      // A busy page runs its timers before the messages that came meanwhile.
      timer = setTimeout(() => (timer = setTimeout(late, GRACE_MS)), ms);
    });
    clearTimeout(timer);
    if (message === LATE) this.#wake = undefined;
    return message;
  }

  send(message: unknown): void {
    this.#port.postMessage(message);
  }

  /** Nothing more will come: whoever waits hears so now. */
  close(): void {
    this.#closed = true;
    this.#port.close();
    this.#wake?.(LATE);
  }
}

export class Sandbox {
  readonly #sources: readonly string[];
  readonly #timeoutMs: number;
  readonly #startTimeoutMs: number;
  readonly #frame: Frame;
  #control: Port | undefined;
  #worker: Inbox | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #disposed = false;

  /** Start a sandbox for these expressions. `broken` are the ones that are not JavaScript. */
  static async start(
    sources: readonly string[],
    options: SandboxOptions,
  ): Promise<{ sandbox: Sandbox; broken: readonly number[] }> {
    const page = globalThis as unknown as Page;
    if (page.document === undefined) throw new Error('title expressions need a page to make their sandboxed frame in');
    const sandbox = new Sandbox(sources, options, page.document.createElement('iframe'));
    try {
      const compiled = await sandbox.#open(page);
      return { sandbox, broken: sources.flatMap((_, i) => (compiled[i] ? [] : [i])) };
    } catch (error) {
      sandbox.dispose();
      throw error;
    }
  }

  private constructor(sources: readonly string[], options: SandboxOptions, frame: Frame) {
    this.#sources = sources;
    this.#timeoutMs = options.timeoutMs ?? 250;
    this.#startTimeoutMs = options.startTimeoutMs ?? 10_000;
    this.#frame = frame;
    // An origin of its own: no access to the page, its cookies or its storage.
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.title = 'gitsheets title sandbox';
    frame.hidden = true;
    frame.style.display = 'none';
    if (options.frameUrl === undefined) frame.srcdoc = SANDBOX_FRAME_HTML;
    else frame.src = String(options.frameUrl);
  }

  async #open(page: Page): Promise<readonly boolean[]> {
    const { document, MessageChannel } = page;
    const { port1, port2 } = new MessageChannel();
    this.#control = port1;
    const ready = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), this.#startTimeoutMs);
      port1.onmessage = ({ data }) => {
        if (data === 'ready') {
          clearTimeout(timer);
          resolve(true);
        } else {
          this.#worker?.close(); // it could not be made, or its script failed
        }
      };
    });
    let sent = false;
    this.#frame.addEventListener('load', () => {
      // Its origin has no name to address it by. Only the port is in the message.
      if (!sent) this.#frame.contentWindow?.postMessage(null, '*', [port2]);
      sent = true;
    });
    (document!.body ?? document!.documentElement).append(this.#frame);
    if (await ready) {
      const compiled = await this.#startWorker();
      if (compiled) return compiled;
    }
    throw new Error(
      'the sandbox for title expressions did not start. The page’s content security policy may block it: a frame made ' +
        `from a string needs script-src '${FRAME_SCRIPT_HASH}' 'unsafe-eval' and worker-src blob:. Serve ` +
        'SANDBOX_FRAME_HTML and pass its address as frameUrl to need neither',
    );
  }

  /** A fresh worker in place of any other, its expressions compiled. */
  async #startWorker(): Promise<readonly boolean[] | undefined> {
    this.#stopWorker();
    const { port1, port2 } = new (globalThis as unknown as Page).MessageChannel();
    const worker = (this.#worker = new Inbox(port1));
    this.#control!.postMessage(null, [port2]);
    worker.send({ compile: this.#sources });
    const reply = await worker.next(this.#startTimeoutMs);
    const valid = Array.isArray(reply) && reply.length === this.#sources.length && reply.every((ok) => typeof ok === 'boolean');
    if (valid && !this.#disposed) return reply as boolean[];
    this.#stopWorker();
    return undefined;
  }

  #stopWorker(): void {
    this.#worker?.close();
    this.#worker = undefined;
  }

  /**
   * Run the expressions numbered `run` for each record. Always answers, in
   * order; calls wait for one another.
   */
  evaluate(run: readonly number[], records: readonly unknown[]): Promise<Outcome[]> {
    const result = this.#queue.then(() => this.#evaluate(run, records));
    this.#queue = result;
    return result;
  }

  async #evaluate(run: readonly number[], records: readonly unknown[]): Promise<Outcome[]> {
    const outcomes: Outcome[] = [];
    const rest = (why: SandboxFailure): Outcome[] => [...outcomes, ...Array<Outcome>(records.length - outcomes.length).fill(why)];
    let timeouts = 0;
    let silent = false;
    while (outcomes.length < records.length) {
      if (this.#disposed) return rest('disposed');
      if (timeouts === TIMEOUTS_IN_A_ROW) return rest('timeout');
      if (!this.#worker && !(await this.#startWorker())) return rest(this.#disposed ? 'disposed' : 'unavailable');
      const worker = this.#worker!;
      const from = outcomes.length;
      worker.send({ run, records: records.slice(from) });
      if ((await worker.next(this.#timeoutMs + BEGIN_MS)) !== 'begin') {
        // Something an earlier record left behind has the worker; once more with a fresh one.
        this.#stopWorker();
        if (silent && !this.#disposed) return rest('unavailable');
        silent = true;
        continue;
      }
      silent = false;
      while (this.#worker === worker && outcomes.length < records.length) {
        const message = await worker.next(this.#timeoutMs);
        if (this.#disposed) break;
        const texts = readAnswer(message, outcomes.length - from, run.length);
        timeouts = message === LATE ? timeouts + 1 : 0;
        outcomes.push(texts ?? (message === LATE ? 'timeout' : 'unavailable'));
        if (!texts) this.#stopWorker();
      }
    }
    return outcomes;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#stopWorker();
    this.#control?.close();
    this.#frame.remove();
  }
}

/** `[index, texts]` as the worker sends it, or `undefined` for anything else. */
function readAnswer(message: unknown, index: number, count: number): ExpressionText[] | undefined {
  if (!Array.isArray(message) || message.length !== 2 || message[0] !== index) return undefined;
  const texts: unknown = message[1];
  if (!Array.isArray(texts) || texts.length !== count) return undefined;
  const clean: ExpressionText[] = [];
  for (const text of Array.from(texts as unknown[])) {
    if (text !== null && typeof text !== 'string') return undefined;
    clean.push(text === null ? null : cleanText(text));
  }
  return clean;
}

/** Cut to length; half a surrogate pair written out, as the core does. */
function cleanText(text: string): string {
  const cut = text.length > TEXT_LIMIT ? text.slice(0, TEXT_LIMIT).replace(/[\ud800-\udbff]$/, '') : text;
  return cut.replace(/\p{Surrogate}/gu, (half) => `\\u${half.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
}
