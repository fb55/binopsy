/**
 * Reads and writes tar archives (ustar), as an example of binopsy:
 * strings of a fixed size ending with a zero, numbers converted from octal
 * digits, names of type flags, a length taken from a field, computed fields,
 * and decoding a stream.
 *
 *   node examples/tar.ts pack <archive.tar> <paths…>
 *   node examples/tar.ts list <archive.tar>
 */
import {
  createReadStream,
  createWriteStream,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  bin,
  bytes,
  decodeStream,
  enumOf,
  map,
  string,
  u8,
  type Codec,
  type Input,
} from "../src/index.ts";

/**
 * A number written as octal digits into `length` bytes, followed by `end`.
 *
 * @param length - The size of the field in bytes.
 * @param end - The characters after the digits.
 * @returns A codec of the number.
 */
function octal(length: number, end = "\0"): Codec<number> {
  return map(bytes(length), {
    decode: (digits) => {
      const text = String.fromCharCode(...digits);
      // The zero blocks that end an archive hold no digits.
      if (/^\0*$/u.test(text)) return 0;
      if (!/^ *[0-7]+[ \0]*$/u.test(text)) throw new Error("invalid octal");
      return Number.parseInt(text, 8);
    },
    encode: (value: number) =>
      Uint8Array.from(
        value.toString(8).padStart(length - end.length, "0") + end,
        (c) => c.charCodeAt(0),
      ),
  });
}

/** A header block (512 bytes), followed by the data, padded to whole blocks. */
export const Entry = bin()
  .field("name", string(100, { terminator: 0 }))
  .field("mode", octal(8))
  .field("uid", octal(8))
  .field("gid", octal(8))
  .field("size", octal(12))
  .field("mtime", octal(12))
  .field("checksum", octal(8, "\0 "))
  // The characters "0", "2" and "5"; others, such as "1" for hard links, stay numbers.
  .field(
    "type",
    enumOf(
      u8,
      { 0x30: "file", 0x32: "symlink", 0x35: "directory" },
      enumOf.keep,
    ),
  )
  .field("linkname", string(100, { terminator: 0 }))
  .field("magic", string(6, { terminator: 0 }))
  .field("version", string(2))
  .field("uname", string(32, { terminator: 0 }))
  .field("gname", string(32, { terminator: 0 }))
  .field("devmajor", octal(8))
  .field("devminor", octal(8))
  .field("prefix", string(155, { terminator: 0 })) // The directories of `name`, if they do not fit in it
  .skip(12)
  .field("data", bytes("size"))
  .align(512) // Whole blocks
  .computed({ size: (entry) => entry.data.length });

/**
 * The bytes of an entry; the checksum is the sum of the header's bytes, with
 * its own counted as spaces.
 *
 * @param entry - The fields of the entry, without its checksum.
 * @returns The header block, then the data padded to whole blocks.
 */
export function pack(entry: Omit<Input<typeof Entry>, "checksum">): Uint8Array {
  const header = Entry.encode({ ...entry, checksum: 0 }).subarray(0, 512);
  const sum =
    header.reduce((a, b) => a + b, 0) -
    header.subarray(148, 156).reduce((a, b) => a + b, 0) +
    8 * 32;
  return Entry.encode({ ...entry, checksum: sum });
}

function* entries(path: string, archive: Stats): Generator<Uint8Array> {
  // Links are archived as links, not followed.
  const stat = lstatSync(path);
  if (stat.dev === archive.dev && stat.ino === archive.ino) return;
  const directory = stat.isDirectory();
  const link = stat.isSymbolicLink();
  if (!directory && !link && !stat.isFile()) {
    throw new Error(`${path} is not a file, a directory or a link`);
  }
  yield pack({
    name: directory ? `${path}/` : path,
    mode: stat.mode & 0o7777,
    uid: stat.uid,
    gid: stat.gid,
    mtime: Math.floor(stat.mtimeMs / 1000),
    type: directory ? "directory" : link ? "symlink" : "file",
    linkname: link ? readlinkSync(path) : "",
    magic: "ustar",
    version: "00",
    uname: "",
    gname: "",
    devmajor: 0,
    devminor: 0,
    prefix: "",
    data: directory || link ? new Uint8Array(0) : readFileSync(path),
  });
  if (directory) {
    for (const name of readdirSync(path)) {
      yield* entries(join(path, name), archive);
    }
  }
}

/**
 * The archive of `paths`.
 *
 * @param paths - The files and directories to archive.
 * @param archive - The file of the archive, which is left out (also through hard links).
 * @yields The entries of `paths`, then the two zero blocks that end an archive.
 */
function* tarball(paths: string[], archive: Stats): Generator<Uint8Array> {
  for (const path of paths) {
    // As tar does, archive a link given with a trailing slash as a link.
    yield* entries(path.replace(/(?<=[^/])\/+$/u, ""), archive);
  }
  yield new Uint8Array(1024);
}

/**
 * @param text - Text from an archive.
 * @returns The text with control characters escaped, so that printing it
 *   cannot move the cursor or start new lines.
 */
function printable(text: string): string {
  return text.replaceAll(
    /\p{Cc}/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

// When run, not imported.
if (import.meta.main) {
  const [command, archive, ...paths] = process.argv.slice(2);
  if (command === "pack") {
    const fd = openSync(archive, "w");
    await pipeline(
      Readable.from(tarball(paths, fstatSync(fd))),
      createWriteStream(archive, { fd }),
    );
  } else if (command === "list") {
    for await (const entry of decodeStream(Entry, createReadStream(archive))) {
      if (entry.name) {
        const { type } = entry;
        console.log(
          printable(
            typeof type === "number" ? String.fromCharCode(type) : type,
          ),
          entry.size,
          printable(
            entry.prefix ? `${entry.prefix}/${entry.name}` : entry.name,
          ),
        );
      }
    }
  } else {
    console.error(
      "usage: node examples/tar.ts pack|list <archive.tar> [paths…]",
    );
    process.exitCode = 1;
  }
}
