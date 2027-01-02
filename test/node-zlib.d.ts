// What the tests use of node:zlib besides what src/ does (src/node-zlib.d.ts).
declare module "node:zlib" {
  export function deflateRawSync(data: Uint8Array, options?: { level?: number; finishFlush?: number }): Uint8Array;
}
