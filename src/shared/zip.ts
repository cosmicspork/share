// Reads a zip that someone sent, trusting nothing it says of itself. The whole
// zip is in memory already, and is small; what has to be bounded is what
// comes out of it.
import { crc32, inflateRawSync } from "node:zlib";
import { MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES, MAX_FILE_BYTES } from "./limits";
import { normalizePath } from "./paths";

/** What is wrong with a zip, in words for whoever sent it. */
export class ZipError extends Error {}

export interface ZipFile {
  path: string;
  bytes: Uint8Array;
}

const END = 0x06054b50;
const END_SIZE = 22;
const ENTRY = 0x02014b50;
const ENTRY_SIZE = 46;
const LOCAL = 0x04034b50;
const LOCAL_SIZE = 30;
const MAX_COMMENT = 0xffff;

const ENCRYPTED = 1;
const STORED = 0;
const DEFLATED = 8;

/**
 * Room past a file's size for inflating it. The Workers runtime grows its output
 * 40 KiB or more at a time, and fails if a step would pass the limit, though the
 * output itself would not.
 */
const SPARE = 1024 * 1024;

// Unix file types, from the top half of an entry's external attributes.
const TYPE = 0o170000;
const REGULAR = 0o100000;
const DIRECTORY = 0o040000;

/**
 * The files in a zip, or a ZipError. It stops at the bundle limits on file
 * count, file size and total size, and takes only plain files whose paths a
 * bundle can have: nothing absolute, no `..` and no links.
 */
export function unzip(zip: Uint8Array): ZipFile[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const end = endOf(view);
  const count = view.getUint16(end + 10, true);
  const size = view.getUint32(end + 12, true);
  const start = view.getUint32(end + 16, true);
  if (view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0 || view.getUint16(end + 8, true) !== count) {
    throw new ZipError("the zip is split over several files");
  }
  if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) throw new ZipError("the zip is in the zip64 format, which a bundle never needs");
  if (start + size > end) throw new ZipError("the zip is cut short or damaged");

  const files: ZipFile[] = [];
  const seen = new Set<string>();
  let at = start;
  let packedTotal = 0;
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (at + ENTRY_SIZE > end || view.getUint32(at, true) !== ENTRY) throw new ZipError("the zip is cut short or damaged");
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true);
    const packedSize = view.getUint32(at + 20, true);
    const fileSize = view.getUint32(at + 24, true);
    const nameSize = view.getUint16(at + 28, true);
    const type = (view.getUint32(at + 38, true) >>> 16) & TYPE;
    const local = view.getUint32(at + 42, true);
    const nameAt = at + ENTRY_SIZE;
    at = nameAt + nameSize + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    if (at > end) throw new ZipError("the zip is cut short or damaged");

    const name = nameOf(zip.subarray(nameAt, nameAt + nameSize));
    // A folder is an entry of its own, and a bundle has no use for it.
    const folder = name.endsWith("/");
    const path = folder ? name.slice(0, -1) : name;
    if (normalizePath(path) === null) throw new ZipError(`the zip has a path that cannot be published: ${JSON.stringify(name.slice(0, 200))}`);
    if (type !== 0 && type !== (folder ? DIRECTORY : REGULAR)) throw new ZipError(`${path} is a link or a special file; a bundle takes only plain files`);
    if (folder) continue;

    if (seen.has(path)) throw new ZipError(`${path} is in the zip twice`);
    seen.add(path);
    if (seen.size > MAX_BUNDLE_FILES) throw new ZipError(`the zip has over ${MAX_BUNDLE_FILES} files, the most a bundle can have`);
    if (flags & ENCRYPTED) throw new ZipError(`${path} is encrypted`);
    if (fileSize > MAX_FILE_BYTES) throw new ZipError(`${path} is larger than ${MAX_FILE_BYTES} bytes`);
    total += fileSize;
    if (total > MAX_BUNDLE_BYTES) throw new ZipError(`the files come to over ${MAX_BUNDLE_BYTES} bytes, the most a bundle can have`);

    // Entries that share their data would be unpacked over and over.
    packedTotal += packedSize;
    if (packedTotal > zip.byteLength) throw new ZipError("the zip's files overlap");
    if (local + LOCAL_SIZE > start || view.getUint32(local, true) !== LOCAL) throw new ZipError("the zip is cut short or damaged");
    const dataAt = local + LOCAL_SIZE + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (dataAt + packedSize > start) throw new ZipError("the zip is cut short or damaged");

    const bytes = unpack(path, zip.subarray(dataAt, dataAt + packedSize), method, fileSize);
    if (crc32(bytes) !== crc) throw new ZipError(`${path} is damaged in the zip`);
    files.push({ path, bytes });
  }
  return files;
}

/** Where the record that ends every zip starts: the last one that ends exactly where the zip does. */
function endOf(view: DataView): number {
  const first = Math.max(0, view.byteLength - END_SIZE - MAX_COMMENT);
  for (let at = view.byteLength - END_SIZE; at >= first; at--) {
    if (view.getUint32(at, true) === END && at + END_SIZE + view.getUint16(at + 20, true) === view.byteLength) return at;
  }
  throw new ZipError("that is not a zip");
}

function nameOf(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ZipError("the zip has a file name that is not UTF-8");
  }
}

/** One file's content, which has to be exactly as long as the zip says. Inflating stops soon after that, whatever is left. */
function unpack(path: string, packed: Uint8Array, method: number, fileSize: number): Uint8Array {
  const wrong = () => new ZipError(`${path} is damaged, or not the ${fileSize} bytes that the zip says it is`);
  let bytes: Uint8Array;
  if (method === STORED) {
    bytes = packed;
  } else if (method === DEFLATED) {
    try {
      bytes = inflateRawSync(packed, { maxOutputLength: fileSize + SPARE });
    } catch {
      throw wrong();
    }
  } else {
    throw new ZipError(`${path} is compressed in a way share cannot read; use deflate, as zip does by default`);
  }
  if (bytes.byteLength !== fileSize) throw wrong();
  return bytes;
}
