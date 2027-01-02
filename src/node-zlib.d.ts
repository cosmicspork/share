// As much of node:zlib as src/shared/zip.ts uses. The Workers runtime has the
// module, and the Workers types leave its types to @types/node.
declare module "node:zlib" {
  export function inflateRawSync(data: Uint8Array, options: { maxOutputLength: number }): Uint8Array;
  export function crc32(data: Uint8Array): number;
}
