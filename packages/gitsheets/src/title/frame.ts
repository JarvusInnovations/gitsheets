// What runs inside the sandbox, as text: the page's own realm never evaluates
// any of it. See specs/behaviors/titles.md "In a browser".
//
// Two layers. The frame has an opaque origin and a policy that allows no
// network, and only starts and stops workers. A worker evaluates a sheet's
// expressions, so one that never returns can be stopped. The page talks to
// each worker over a port the frame passes on.

/** The globals of the core's engine; the worker drops every other. */
export const ENGINE_GLOBALS: readonly string[] = (
  'globalThis Infinity NaN undefined eval isFinite isNaN parseFloat parseInt decodeURI decodeURIComponent encodeURI ' +
  'encodeURIComponent Object Function Boolean Symbol Error AggregateError EvalError RangeError ReferenceError ' +
  'SyntaxError TypeError URIError Number BigInt Math Date String RegExp Array Map Set WeakMap WeakSet WeakRef ' +
  'ArrayBuffer DataView Float16Array Float32Array Float64Array Int8Array Int16Array Int32Array Uint8Array ' +
  'Uint8ClampedArray Uint16Array Uint32Array BigInt64Array BigUint64Array JSON Promise Proxy Reflect'
).split(' ');

/**
 * Built-in members browsers have and the core's engine lacks (as of Chrome
 * 157), by holder. Dropped too, so a template that needs one falls back here as
 * it will once the record is saved.
 */
const EXTRA_MEMBERS: Readonly<Record<string, string>> = {
  'String.prototype':
    'anchor big blink bold fixed fontcolor fontsize italics link small strike sub substr sup trimLeft trimRight',
  'Iterator.prototype': 'drop every filter find flatMap forEach includes join map reduce some take toArray',
  RegExp: "$1 $2 $3 $4 $5 $6 $7 $8 $9 $_ $& $+ $` $' input lastMatch lastParen leftContext rightContext escape",
  'RegExp.prototype': 'compile',
  Array: 'fromAsync',
  'ArrayBuffer.prototype': 'detached transfer transferToFixedLength',
  Uint8Array: 'fromBase64 fromHex',
  'Uint8Array.prototype': 'setFromBase64 setFromHex toBase64 toHex',
  'Date.prototype': 'toTemporalInstant',
  Error: 'captureStackTrace isError stackTraceLimit',
  JSON: 'isRawJSON rawJSON',
};

// The realm is the core's deterministic one (rust/gitsheets-core/src/engine.rs;
// specs/rust-core.md "Determinism rule for definition snippets") made out of
// the browser's: no clock, no randomness, no locale, local time is UTC.
const DETERMINISTIC_REALM = String.raw`
  const D = Date;
  const P = D.prototype;
  const why = ': gitsheets definition snippets must be a pure function of their inputs';
  const deny = (what) => function () {
    throw new TypeError(what + ' is not available in a gitsheets snippet: it is nondeterministic' + why);
  };
  const define = (obj, key, value) =>
    Object.defineProperty(obj, key, { value, writable: true, configurable: true, enumerable: false });
  const isObject = (v) => v !== null && (typeof v === 'object' || typeof v === 'function');
  const isDate = (v) => {
    if (!isObject(v)) return false;
    try {
      P.getTime.call(v);
      return true;
    } catch {
      return false;
    }
  };

  // --- string → time value ---------------------------------------------
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const leap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const monthDays = (y, m) => [31, leap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  const MAX = 8.64e15;
  // y/mo/d/h/mi/s/ms are integers; offset in minutes east of UTC.
  const timeOf = (y, mo, d, h, mi, s, ms, offset) => {
    const t0 = new D(0);
    P.setUTCFullYear.call(t0, y, mo - 1, d);
    P.setUTCHours.call(t0, h, mi, s, ms);
    const t = P.getTime.call(t0) - offset * 60000;
    return Math.abs(t) <= MAX ? t : NaN;
  };
  const ISO = /^([+-]\d{6}|\d{4})(?:-(\d{2})(?:-(\d{2}))?)?(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{3}))?)?(Z|([+-])(\d{2}):(\d{2}))?)?$/;
  const parseIso = (m) => {
    if (m[1] === '-000000') return NaN;
    const y = Number(m[1]);
    const mo = m[2] === undefined ? 1 : Number(m[2]);
    const d = m[3] === undefined ? 1 : Number(m[3]);
    const h = m[4] === undefined ? 0 : Number(m[4]);
    const mi = m[5] === undefined ? 0 : Number(m[5]);
    const s = m[6] === undefined ? 0 : Number(m[6]);
    const ms = m[7] === undefined ? 0 : Number(m[7]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return NaN;
    if (mi > 59 || s > 59) return NaN;
    // 24:00 is end-of-day only (boa also takes 24:01 / 24:00:00.001 — a boa
    // bug the spec records as a known divergence).
    if (h > 24 || (h === 24 && (mi !== 0 || s !== 0 || ms !== 0))) return NaN;
    let offset = 0;
    if (m[9] !== undefined) {
      const oh = Number(m[10]);
      const om = Number(m[11]);
      if (oh > 23 || om > 59) return NaN;
      offset = (m[9] === '-' ? -1 : 1) * (oh * 60 + om);
    }
    return timeOf(y, mo, d, h, mi, s, ms, offset);
  };
  const namedTime = (d, mo, y, h, mi, s, offset) => {
    const yn = Number(y);
    const mn = MONTHS.indexOf(mo) + 1;
    const dn = Number(d);
    const hn = Number(h);
    const min = Number(mi);
    const sn = Number(s);
    if (dn < 1 || dn > monthDays(yn, mn) || hn > 23 || min > 59 || sn > 59) return NaN;
    return timeOf(yn, mn, dn, hn, min, sn, 0, offset);
  };
  const DN = DAYS.join('|');
  const MN = MONTHS.join('|');
  const TO_STRING = new RegExp('^(?:' + DN + ') (' + MN + ') (\\d{2}) (-\\d{4,}|\\d{4}) (\\d{2}):(\\d{2}):(\\d{2}) GMT([+-])(\\d{2})(\\d{2})$');
  const TO_UTC_STRING = new RegExp('^(?:' + DN + '), (\\d{2}) (' + MN + ') (-\\d{4,}|\\d{4}) (\\d{2}):(\\d{2}):(\\d{2}) GMT$');
  const parse = (input) => {
    const s = String(input);
    let m = ISO.exec(s);
    if (m) return parseIso(m);
    m = TO_STRING.exec(s);
    if (m) {
      if (Number(m[9]) > 59) return NaN;
      const offset = (m[7] === '-' ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9]));
      return namedTime(m[2], m[1], m[3], m[4], m[5], m[6], offset);
    }
    m = TO_UTC_STRING.exec(s);
    if (m) return namedTime(m[1], m[2], m[3], m[4], m[5], m[6], 0);
    return NaN;
  };

  // ToPrimitive(v, default), as the Date constructor applies it.
  const toPrimitive = (v) => {
    if (!isObject(v)) return v;
    const exotic = v[Symbol.toPrimitive];
    if (exotic !== undefined && exotic !== null) {
      const r = exotic.call(v, 'default');
      if (isObject(r)) throw new TypeError('Cannot convert object to primitive value');
      return r;
    }
    for (const name of ['valueOf', 'toString']) {
      const f = v[name];
      if (typeof f === 'function') {
        const r = f.call(v);
        if (!isObject(r)) return r;
      }
    }
    throw new TypeError('Cannot convert object to primitive value');
  };

  // --- the Date constructor ---------------------------------------------
  const SafeDate = function Date(...args) {
    if (new.target === undefined) {
      throw new TypeError('Date() is not available in a gitsheets snippet: it reads the clock' + why);
    }
    if (args.length === 0) {
      throw new TypeError('new Date() with no arguments is not available in a gitsheets snippet: it reads the clock' + why);
    }
    if (args.length === 1) {
      const v = args[0];
      if (isDate(v)) return Reflect.construct(D, [P.getTime.call(v)], new.target);
      const p = toPrimitive(v);
      return Reflect.construct(D, [typeof p === 'string' ? parse(p) : p], new.target);
    }
    // new Date(y, m, …) reads local time; local is UTC here.
    return Reflect.construct(D, [D.UTC(...args)], new.target);
  };
  SafeDate.prototype = P;
  define(P, 'constructor', SafeDate);
  SafeDate.UTC = D.UTC;
  SafeDate.parse = { parse(s) { return parse(s); } }.parse;
  SafeDate.now = deny('Date.now()');
  define(globalThis, 'Date', SafeDate);
  Math.random = deny('Math.random()');

  // --- Date.prototype: local time is UTC --------------------------------
  for (const name of ['FullYear', 'Month', 'Date', 'Day', 'Hours', 'Minutes', 'Seconds', 'Milliseconds']) {
    define(P, 'get' + name, P['getUTC' + name]);
    if (name !== 'Day') define(P, 'set' + name, P['setUTC' + name]);
  }
  define(P, 'getYear', function getYear() {
    return P.getUTCFullYear.call(this) - 1900;
  });
  // Annex B setYear, at UTC: a NaN time starts from +0; 0–99 means 1900+.
  define(P, 'setYear', function setYear(year) {
    let t = P.getTime.call(this);
    if (Number.isNaN(t)) t = 0;
    const y = Number(year);
    if (Number.isNaN(y)) return P.setTime.call(this, NaN);
    const yi = Math.trunc(y);
    const full = yi >= 0 && yi <= 99 ? 1900 + yi : y;
    const tmp = new D(t);
    P.setUTCFullYear.call(tmp, full);
    return P.setTime.call(this, P.getTime.call(tmp));
  });
  define(P, 'getTimezoneOffset', function getTimezoneOffset() {
    return Number.isNaN(P.getTime.call(this)) ? NaN : 0;
  });

  const pad = (n, w) => String(n).padStart(w, '0');
  const datePart = (d) => {
    const y = P.getUTCFullYear.call(d);
    return DAYS[P.getUTCDay.call(d)] + ' ' + MONTHS[P.getUTCMonth.call(d)] + ' ' +
      pad(P.getUTCDate.call(d), 2) + ' ' + (y < 0 ? '-' : '') + pad(Math.abs(y), 4);
  };
  const timePart = (d) =>
    pad(P.getUTCHours.call(d), 2) + ':' + pad(P.getUTCMinutes.call(d), 2) + ':' +
    pad(P.getUTCSeconds.call(d), 2) + ' GMT+0000';
  const invalid = (d) => Number.isNaN(P.getTime.call(d));
  define(P, 'toString', function toString() {
    return invalid(this) ? 'Invalid Date' : datePart(this) + ' ' + timePart(this);
  });
  define(P, 'toDateString', function toDateString() {
    return invalid(this) ? 'Invalid Date' : datePart(this);
  });
  define(P, 'toTimeString', function toTimeString() {
    return invalid(this) ? 'Invalid Date' : timePart(this);
  });
  for (const m of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
    define(P, m, function () {
      throw new TypeError('Date.prototype.' + m + '() is not available in a gitsheets snippet: it reads the host locale and time zone' + why);
    });
  }

  // --- locale-sensitive methods: boa's locale-free behavior ---------------
  define(String.prototype, 'localeCompare', function localeCompare(that) {
    if (this === null || this === undefined) {
      throw new TypeError('String.prototype.localeCompare called on null or undefined');
    }
    const a = String(this);
    const b = String(that);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const upper = String.prototype.toUpperCase;
  const lower = String.prototype.toLowerCase;
  define(String.prototype, 'toLocaleUpperCase', function toLocaleUpperCase() {
    return upper.call(this);
  });
  define(String.prototype, 'toLocaleLowerCase', function toLocaleLowerCase() {
    return lower.call(this);
  });
  const numberValue = Number.prototype.valueOf;
  define(Number.prototype, 'toLocaleString', function toLocaleString() {
    return String(numberValue.call(this));
  });
  const bigintValue = BigInt.prototype.valueOf;
  define(BigInt.prototype, 'toLocaleString', function toLocaleString() {
    return String(bigintValue.call(this));
  });
  const joinLocale = function toLocaleString() {
    const o = Object(this);
    const len = Math.min(Math.max(Math.trunc(Number(o.length)) || 0, 0), Number.MAX_SAFE_INTEGER);
    let out = '';
    for (let k = 0; k < len; k++) {
      if (k > 0) out += ', ';
      const e = o[k];
      if (e !== undefined && e !== null) out += String(e.toLocaleString());
    }
    return out;
  };
  define(Array.prototype, 'toLocaleString', joinLocale);
  define(Object.getPrototypeOf(Int8Array.prototype), 'toLocaleString', joinLocale);
`;

/**
 * The worker's script. Its first message carries a port. On it, `{ compile }`
 * comes first, then any number of `{ run, records }`; each record's answer
 * goes back by itself, so the page sees which one a runaway stopped at.
 */
export const WORKER_SOURCE = `(() => {
  const { ownKeys, getPrototypeOf, deleteProperty } = Reflect;
  const compile = eval; // called by this name it works in the global scope, as the core compiles
  const serve = (port) => {
    const send = port.postMessage.bind(port);
    let snippets = [];
    port.onmessage = ({ data }) => {
      if (data.compile) {
        snippets = data.compile.map((source) => {
          try {
            return compile('(record) => { with (record) { return (' + source + ') } }');
          } catch {
            return null;
          }
        });
        send(snippets.map((snippet) => typeof snippet === 'function'));
        return;
      }
      const { run, records } = data;
      send('begin');
      for (let i = 0; i < records.length; i++) {
        const texts = [];
        for (let n = 0; n < run.length; n++) {
          texts[n] = null;
          try {
            const value = snippets[run[n]](records[i]);
            const kind = typeof value;
            if (kind === 'string' || kind === 'number' || kind === 'boolean' || kind === 'bigint') texts[n] = '' + value;
          } catch {}
        }
        send([i, texts]);
      }
    };
  };
  let serving = false;
  self.onmessage = (event) => {
    if (serving) return;
    serving = true;
    serve(event.ports[0]);
  };
  (() => {${DETERMINISTIC_REALM}})();
  const extra = ${JSON.stringify(EXTRA_MEMBERS)};
  for (const owner in extra) {
    const holder = owner.split('.').reduce((at, name) => at && at[name], globalThis);
    if (holder) for (const name of extra[owner].split(' ')) deleteProperty(holder, name);
  }
  const keep = new Set(${JSON.stringify(ENGINE_GLOBALS)});
  for (let scope = globalThis; scope && scope !== Object.prototype; scope = getPrototypeOf(scope)) {
    for (const name of ownKeys(scope)) if (!keep.has(name)) deleteProperty(scope, name);
  }
})()`;

const FRAME_SOURCE = `(() => {
  const url = URL.createObjectURL(new Blob([${JSON.stringify(WORKER_SOURCE).replaceAll('<', '\\u003c')}], { type: 'text/javascript' }));
  addEventListener('message', (event) => {
    const control = event.ports[0];
    if (event.source !== parent || !control) return;
    let worker;
    control.onmessage = ({ ports }) => {
      if (worker) worker.terminate();
      try {
        worker = new Worker(url);
        worker.onerror = () => control.postMessage('failed');
        worker.postMessage(null, [ports[0]]);
      } catch {
        control.postMessage('failed');
      }
    };
    control.postMessage('ready');
  });
})()`;

/**
 * The hash of the frame's only script, as a content security policy names it.
 * A change to the script changes it; title.test.ts says to what.
 */
export const FRAME_SCRIPT_HASH = 'sha256-50hFUYwtGwY8r3fqkMPer5VUZt/Ib7zJxhHb17zdSbQ=';

/**
 * The frame's document. Its policy admits that script, lets it and its workers
 * evaluate text, and allows nothing to be fetched from anywhere.
 */
export const SANDBOX_FRAME_HTML =
  '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
  `default-src 'none'; script-src '${FRAME_SCRIPT_HASH}' 'unsafe-eval'; worker-src blob:; connect-src 'none'` +
  `; base-uri 'none'; form-action 'none'"><script>${FRAME_SOURCE}</script>`;
