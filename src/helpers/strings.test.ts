import { describe, expect, it } from "vitest";

import { escapeLiteralString } from "./strings";

const bytes = (text: string) => Uint8Array.from(text, char => char.charCodeAt(0));

describe("escapeLiteralString", () => {
  it("returns the input when nothing needs an escape", () => {
    const input = bytes("plain\ntext");

    expect(escapeLiteralString(input)).toBe(input);
  });

  it("escapes the backslash and both parentheses", () => {
    expect(escapeLiteralString(bytes("a\\(b)"))).toEqual(bytes("a\\\\\\(b\\)"));
  });

  it("writes CR as \\r and leaves LF as it is", () => {
    expect(escapeLiteralString(bytes("a\r\nb\rc"))).toEqual(bytes("a\\r\nb\\rc"));
  });
});
