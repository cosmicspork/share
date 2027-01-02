// Writes zips, honest ones and not. Its own inflating counterpart is what is
// under test, so the bytes here are laid out by hand.
import { crc32 } from "node:zlib";

export interface ZipEntry {
  name: string | Uint8Array;
  content?: string | Uint8Array;
  /** Left as it is, rather than deflated. */
  store?: boolean;
  /** The Unix mode, file type included. */
  mode?: number;
  /** What the zip says, where that is not the truth. */
  says?: { size?: number; packedSize?: number; crc?: number; method?: number; flags?: number };
  /** Deflated data to put in as it is, in place of `content`. */
  packed?: Uint8Array;
  /** Point at the data of the entry with this index, in place of its own. */
  shares?: number;
}

const bytesOf = (data: string | Uint8Array): Uint8Array => (typeof data === "string" ? new TextEncoder().encode(data) : data);

export async function deflate(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Response(data).body!.pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
}

export function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

function record(size: number, fields: [number, 2 | 4, number][]): Uint8Array {
  const view = new DataView(new ArrayBuffer(size));
  for (const [at, width, value] of fields) width === 2 ? view.setUint16(at, value, true) : view.setUint32(at, value >>> 0, true);
  return new Uint8Array(view.buffer);
}

export async function zip(entries: ZipEntry[], comment = ""): Promise<Uint8Array> {
  const locals: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  const starts: number[] = [];
  let at = 0;
  for (const e of entries) {
    const name = bytesOf(e.name);
    const content = bytesOf(e.content ?? "");
    const packed = e.packed ?? (e.store ? content : await deflate(content));
    const method = e.says?.method ?? (e.store ? 0 : 8);
    const crc = e.says?.crc ?? crc32(content);
    const packedSize = e.says?.packedSize ?? packed.byteLength;
    const size = e.says?.size ?? content.byteLength;
    const start = e.shares === undefined ? at : starts[e.shares]!;
    starts.push(start);
    if (e.shares === undefined) {
      const local = join([record(30, [[0, 4, 0x04034b50], [4, 2, 20], [8, 2, method], [14, 4, crc], [18, 4, packedSize], [22, 4, size], [26, 2, name.byteLength]]), name, packed]);
      locals.push(local);
      at += local.byteLength;
    }
    central.push(
      record(46, [
        [0, 4, 0x02014b50],
        [4, 2, (3 << 8) | 20],
        [6, 2, 20],
        [8, 2, e.says?.flags ?? 0x800],
        [10, 2, method],
        [16, 4, crc],
        [20, 4, packedSize],
        [24, 4, size],
        [28, 2, name.byteLength],
        [38, 4, (e.mode ?? 0o100644) * 0x10000],
        [42, 4, start],
      ]),
      name,
    );
  }
  const directory = join(central);
  const note = bytesOf(comment);
  return join([
    ...locals,
    directory,
    record(22, [[0, 4, 0x06054b50], [8, 2, entries.length], [10, 2, entries.length], [12, 4, directory.byteLength], [16, 4, at], [20, 2, note.byteLength]]),
    note,
  ]);
}
