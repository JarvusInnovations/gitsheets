// A tiny LRU over a Map's insertion order, for what the local backend keeps
// warm in memory: values derived from commits, which any clone computes the
// same (specs/api/http.md § Principles).

export class Lru<V> {
  readonly #max: number;
  readonly #map = new Map<string, V>();
  constructor(max: number) {
    this.#max = max;
  }
  get(key: string): V | undefined {
    const v = this.#map.get(key);
    if (v !== undefined) {
      this.#map.delete(key);
      this.#map.set(key, v);
    }
    return v;
  }
  delete(key: string): void {
    this.#map.delete(key);
  }
  /** Remove `key` only while it still holds `value`. */
  deleteIf(key: string, value: V): void {
    if (this.#map.get(key) === value) this.#map.delete(key);
  }
  set(key: string, v: V): void {
    this.#map.delete(key);
    this.#map.set(key, v);
    while (this.#map.size > this.#max) this.#map.delete(this.#map.keys().next().value as string);
  }
}

/**
 * The cached promise under `key`, or a new one from `make`, cached. A promise
 * that rejects is removed only while it is still the one cached: an entry set
 * again under the key meanwhile (after an eviction) is kept.
 */
export function memo<V>(cache: Lru<Promise<V>>, key: string, make: () => Promise<V>): Promise<V> {
  let p = cache.get(key);
  if (p === undefined) {
    const made = make();
    cache.set(key, made);
    made.catch(() => cache.deleteIf(key, made));
    p = made;
  }
  return p;
}
