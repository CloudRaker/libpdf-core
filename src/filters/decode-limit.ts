/**
 * Thrown when a stream decodes to more than `LoadOptions.maxDecodedStreamBytes`.
 *
 * The library never recovers from this error: a load, an object read and a
 * text extraction stop with it.
 */
export class DecodeLimitError extends Error {
  /** The limit, in bytes. */
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`A stream decodes to more than ${maxBytes} bytes, the limit for one stream`);
    this.name = "DecodeLimitError";
    this.maxBytes = maxBytes;
  }
}

/** @internal Checks `LoadOptions.maxDecodedStreamBytes`: undefined means no limit. */
export function checkMaxDecodedBytes(value: number | undefined): number | undefined {
  if (value !== undefined && !(value >= 0)) {
    throw new RangeError(`maxDecodedStreamBytes must be a number of bytes, got ${value}`);
  }

  return value;
}
