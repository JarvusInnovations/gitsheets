// The WebAssembly JavaScript API, as far as ./index.ts uses it. Its types ship
// with TypeScript's DOM library, which this package does not compile against.
declare namespace WebAssembly {
  class Module {
    private readonly module: never;
  }
  interface Instance {
    readonly exports: Readonly<Record<string, unknown>>;
  }
  interface Memory {
    readonly buffer: ArrayBuffer;
  }
  function compile(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<Module>;
  function instantiate(module: Module, imports: Readonly<Record<string, never>>): Promise<Instance>;
}
