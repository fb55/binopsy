import { Codec, type AnyCodec } from "./codec.ts";
import type { Gen } from "./compile.ts";
import { DecodeError, EncodeError, within } from "./errors.ts";

/** What the `decode` function of a `custom` codec returns. */
export interface DecodeResult<O> {
  /** The value (which may be `undefined`). */
  value: O;
  /**
   * The number of bytes the value takes, from the start of the bytes
   * `decode` got (at most their number; with a fixed `size`, exactly it).
   */
  bytesRead: number;
}

/** The functions of a `custom` codec. */
export interface CustomOptions<O, I = O> {
  /**
   * The size of every value in bytes, if it is fixed: `decode` then gets
   * exactly that many, and `encode` must return that many. Or a function of
   * a value giving its size, which `sizeOf` calls instead of encoding it.
   */
  size?: number | ((value: I) => number) | undefined;
  /**
   * Decodes the value at the start of `bytes`, which run to the end of the
   * input (or region). Returns `undefined` if it needs more bytes and
   * `final` is false: in a stream, more may follow, and it is called again
   * with them. It must have no side effects, as it may be called again for
   * the same value.
   */
  decode: (bytes: Uint8Array, final: boolean) => DecodeResult<O> | undefined;
  /** The bytes of a value. Without it, the codec only decodes. */
  encode: (value: I) => Uint8Array;
}

/**
 * A codec of functions of your own, for encodings the other codecs cannot
 * express.
 *
 * `decode(bytes, final)` returns `{ value, bytesRead }`, or `undefined` if
 * it needs more bytes and `final` is false; without `encode`, the codec only
 * decodes. In a stream, `decode` is then called again with all the bytes so
 * far, so it should look at a bounded number of them (for text up to a
 * delimiter, `string({ terminator, max })` reads each byte once). A
 * `DecodeError` that `decode` throws keeps its code, and its offset is moved
 * from the bytes `decode` got to the input's. See the README section on
 * custom encodings.
 *
 * @param options - `decode`, and optionally `encode` and `size`.
 * @returns A codec of the values `decode` returns.
 * @throws {TypeError} If an option is unknown or invalid (when defined).
 * @example
 * // Variable-length integers (LEB128) of up to 32 bits, only decoded
 * const varint = custom({
 *   decode(bytes, final) {
 *     let value = 0;
 *     for (let i = 0; i < bytes.length && i < 5; i++) {
 *       if (i === 4 && bytes[i] > 0x0f) throw new Error("varint exceeds u32");
 *       value += (bytes[i] & 0x7f) * 2 ** (7 * i);
 *       if (bytes[i] < 0x80) return { value, bytesRead: i + 1 };
 *     }
 *     if (!final && bytes.length < 5) return undefined;
 *     throw new Error("invalid varint");
 *   },
 * });
 */
export function custom<O, I = O>(options: CustomOptions<O, I>): Codec<O, I>;
export function custom<O>(
  options: Omit<CustomOptions<O>, "encode">,
): Codec<O, never>;
export function custom(
  options: CustomOptions<unknown> | Omit<CustomOptions<unknown>, "encode">,
): AnyCodec {
  for (const key of Object.keys(options)) {
    if (!["size", "decode", "encode"].includes(key)) {
      throw new TypeError(`unknown option \`${key}\``);
    }
  }
  const { size } = options;
  if (
    !(size === undefined || typeof size === "function") &&
    !(Number.isSafeInteger(size) && size >= 0)
  ) {
    throw new TypeError(`invalid size ${String(size)}`);
  }
  if (typeof options.decode !== "function") {
    throw new TypeError("`decode` is not a function");
  }
  const encode = "encode" in options ? options.encode : undefined;
  if (encode !== undefined && typeof encode !== "function") {
    throw new TypeError("`encode` is not a function");
  }
  return new Custom(size ?? Number.NaN, options.decode, encode);
}

type Decode = CustomOptions<unknown>["decode"];

/**
 * @param decode - The decode function of the codec.
 * @param bytes - The input.
 * @param start - The offset of the value.
 * @param end - The offset where the input (or region) ends.
 * @param final - Whether no more input will follow.
 * @param size - The size of every value, or `NaN` if it varies.
 * @returns The result of `decode` for `bytes[start..end]`, checked.
 */
// oxlint-disable-next-line max-params -- An object for the arguments would be allocated for each value.
function decodeWith(
  decode: Decode,
  bytes: Uint8Array,
  start: number,
  end: number,
  final: boolean,
  size: number,
): DecodeResult<unknown> | undefined {
  let result;
  try {
    result = decode(bytes.subarray(start, end), final);
  } catch (e) {
    // Offsets of errors of `decode` are in the bytes it got.
    throw e instanceof DecodeError ? within(e, start, [], start) : e;
  }
  if (result === undefined) return undefined;
  const read = (result as Partial<DecodeResult<unknown>> | null)?.bytesRead;
  if (
    typeof result !== "object" ||
    result === null ||
    !("value" in result) ||
    read === undefined ||
    !(Number.isSafeInteger(read) && read >= 0 && read <= end - start) ||
    (Number.isFinite(size) && read !== size)
  ) {
    const returned =
      read === undefined
        ? typeof result === "object" && result !== null
          ? "no bytesRead"
          : String(result)
        : `bytesRead ${read}`;
    throw new DecodeError(
      "invalid",
      `decode returned ${returned}, not a value and its size in the ${end - start} bytes it got`,
      start,
    );
  }
  return result;
}

/**
 * @param encode - The encode function of the codec.
 * @param value - The value to encode.
 * @param size - The size of every value, or `NaN` if it varies.
 * @returns The bytes, checked to be a `Uint8Array` of the size.
 */
function encodeWith(
  encode: CustomOptions<unknown>["encode"],
  value: unknown,
  size: number,
): Uint8Array {
  const bytes = encode(value);
  if (!(bytes instanceof Uint8Array)) {
    throw new EncodeError(`encode returned ${String(bytes)}, not bytes`);
  }
  if (Number.isFinite(size) && bytes.length !== size) {
    throw new EncodeError(
      `encode returned ${bytes.length} bytes, but the size is ${size}`,
    );
  }
  return bytes;
}

/**
 * @param measure - The size function of the codec.
 * @param value - The value to measure.
 * @returns Its size, checked.
 */
function measureWith(
  measure: (value: unknown) => number,
  value: unknown,
): number {
  const size = measure(value);
  if (!(Number.isSafeInteger(size) && size >= 0)) {
    throw new EncodeError(`size returned ${String(size)}, not a size`);
  }
  return size;
}

class Custom extends Codec {
  private readonly fn: Decode;
  private readonly toBytes: CustomOptions<unknown>["encode"] | undefined;
  private readonly measure: ((value: unknown) => number) | undefined;

  constructor(
    size: NonNullable<CustomOptions<unknown>["size"]>,
    decode: Decode,
    encode: CustomOptions<unknown>["encode"] | undefined,
  ) {
    super(typeof size === "number" ? size : Number.NaN, true);
    this.fn = decode;
    this.toBytes = encode;
    this.measure = typeof size === "function" ? size : undefined;
  }

  emitRead(g: Gen, wanted: boolean): string {
    const { size } = this;
    const fixed = Number.isFinite(size);
    if (fixed) g.need(size);
    g.flush();
    const result = g.let("undefined", "let");
    const call = `${g.k(decodeWith)}(${g.k(this.fn)}, buf, o, ${fixed ? `o + ${size}` : "end"}, ${fixed ? "true" : "cur.final"}, ${size})`;
    if (!fixed && g.mode === "resume") {
      // Called again with more bytes, until it has the value.
      g.line("for (;;) {");
      g.guard(`${result} = ${call};`);
      g.line(
        `if (${result} !== undefined || cur.final) break; yield end + 1; ${g.reload()} }`,
      );
    } else {
      g.guard(`${result} = ${call};`);
    }
    // Values of a fixed size have all their bytes: more will not help.
    g.check(
      `${result} === undefined`,
      fixed ? "invalid" : "end-of-input",
      fixed
        ? `"decode returned undefined for the ${size} bytes of the value"`
        : '"unexpected end of input"',
    );
    const v = wanted ? g.let(`${result}.value`) : "";
    if (fixed) g.skip(size);
    else g.seek(`o + ${result}.bytesRead`);
    return v;
  }

  emitWrite(g: Gen, value: string): void {
    if (!this.toBytes) {
      g.fail(
        "invalid",
        '"this value can only be decoded (it has no encode function)"',
      );
      return;
    }
    if (g.mode === "size" && this.measure) {
      g.skip(g.callback(measureWith, g.k(this.measure), value));
      return;
    }
    const bytes = g.callback(
      encodeWith,
      g.k(this.toBytes),
      value,
      String(this.size),
    );
    const n = Number.isFinite(this.size) ? this.size : `${bytes}.length`;
    g.need(n);
    g.write(`buf.set(${bytes}, ${g.at()});`);
    g.skip(n);
  }
}
