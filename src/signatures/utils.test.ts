import { describe, expect, it } from "vitest";

import { stripDerPadding } from "./utils";

describe("stripDerPadding", () => {
  it("strips padding after a short-form length", () => {
    const bytes = new Uint8Array([0x30, 0x02, 0x05, 0x00, 0x00, 0x00, 0x00]);

    expect(stripDerPadding(bytes)).toEqual(new Uint8Array([0x30, 0x02, 0x05, 0x00]));
  });

  it("strips padding after a long-form length", () => {
    const content = new Uint8Array(200).fill(0x01);
    const bytes = new Uint8Array([0x30, 0x81, 200, ...content, 0x00, 0x00]);

    expect(stripDerPadding(bytes)).toHaveLength(203);
  });

  it("keeps trailing zeros that belong to the element", () => {
    const bytes = new Uint8Array([0x04, 0x03, 0x00, 0x00, 0x00, 0x00]);

    expect(stripDerPadding(bytes)).toEqual(new Uint8Array([0x04, 0x03, 0x00, 0x00, 0x00]));
  });

  it("returns the input when the length is indefinite", () => {
    const bytes = new Uint8Array([0x30, 0x80, 0x00, 0x00]);

    expect(stripDerPadding(bytes)).toBe(bytes);
  });
});
