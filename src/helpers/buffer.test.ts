import { describe, expect, it } from "vitest";

import { findBytes } from "./buffer";

describe("findBytes", () => {
  const buffer = new Uint8Array([1, 2, 3, 1, 2, 4]);

  it("returns the index of the first match", () => {
    expect(findBytes(buffer, new Uint8Array([1, 2]))).toBe(0);
    expect(findBytes(buffer, new Uint8Array([2, 4]))).toBe(4);
  });

  it("starts the search at startFrom", () => {
    expect(findBytes(buffer, new Uint8Array([1, 2]), 1)).toBe(3);
  });

  it("returns -1 when the pattern is absent or longer than the buffer", () => {
    expect(findBytes(buffer, new Uint8Array([4, 1]))).toBe(-1);
    expect(findBytes(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(-1);
  });
});
