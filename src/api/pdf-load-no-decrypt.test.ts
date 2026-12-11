import { PdfDict } from "#src/objects/pdf-dict";
import { PdfRef } from "#src/objects/pdf-ref";
import { PdfStream } from "#src/objects/pdf-stream";
import { PdfString } from "#src/objects/pdf-string";
import { loadFixture } from "#src/test-utils";
import { describe, expect, it } from "vitest";

import { PDF } from "./pdf";

const objects = (pdf: PDF) => {
  const registry = pdf.context.registry;
  const found = new Map<number, unknown>();

  for (let n = 1; n < registry.nextObjectNumber; n++) {
    const obj = registry.resolve(PdfRef.of(n, 0));

    if (obj) {
      found.set(n, obj);
    }
  }

  return found;
};

const contains = (haystack: Uint8Array, needle: Uint8Array) =>
  needle.length > 0 && Buffer.from(haystack).includes(Buffer.from(needle));

describe("PDF.load with decrypt: false", () => {
  // Fixtures with no object streams: the page tree must be readable without decryption.
  const fixtures = ["PasswordSample-40bit.pdf", "PasswordSample-128bit.pdf"];

  it.each(fixtures)("loads %s with no password and reports encryption", async name => {
    const bytes = await loadFixture("encryption", name);
    const pdf = await PDF.load(bytes, { decrypt: false });

    expect(pdf.isEncrypted).toBe(true);
    expect(pdf.isAuthenticated).toBe(false);
    expect(pdf.getPageCount()).toBeGreaterThan(0);
  });

  it.each(fixtures)("keeps the stored bytes of a stream in %s", async name => {
    const bytes = await loadFixture("encryption", name);
    const stored = objects(await PDF.load(bytes, { decrypt: false }));
    const plain = objects(await PDF.load(bytes, { credentials: "user" }));
    let checked = 0;

    for (const [n, obj] of stored) {
      const other = plain.get(n);

      if (obj instanceof PdfStream && other instanceof PdfStream) {
        expect(contains(bytes, obj.data)).toBe(true);

        if (obj.data.length > 0 && !Buffer.from(obj.data).equals(Buffer.from(other.data))) {
          checked++;
        }
      }
    }

    expect(checked).toBeGreaterThan(0);
  });

  it.each(fixtures)("keeps the stored bytes of a string in %s", async name => {
    const bytes = await loadFixture("encryption", name);
    const stored = objects(await PDF.load(bytes, { decrypt: false }));
    const plain = objects(await PDF.load(bytes, { credentials: "user" }));
    let checked = 0;

    for (const [n, obj] of stored) {
      const other = plain.get(n);

      if (!(obj instanceof PdfDict) || obj instanceof PdfStream || !(other instanceof PdfDict)) {
        continue;
      }

      for (const [key, value] of obj) {
        const decrypted = other.get(key);

        if (value instanceof PdfString && decrypted instanceof PdfString) {
          if (!Buffer.from(value.bytes).equals(Buffer.from(decrypted.bytes))) {
            checked++;
          }
        }
      }
    }

    expect(checked).toBeGreaterThan(0);
  });

  it("cannot read an object stream, as the stream is encrypted", async () => {
    const bytes = await loadFixture("encryption", "PasswordSample-256bit.pdf");

    await expect(PDF.load(bytes, { decrypt: false })).rejects.toThrow();
  });

  it("ignores credentials", async () => {
    const bytes = await loadFixture("encryption", "PasswordSample-128bit.pdf");
    const pdf = await PDF.load(bytes, { decrypt: false, credentials: "user" });

    expect(pdf.isAuthenticated).toBe(false);
  });

  it("returns the original bytes from a save with no changes", async () => {
    const bytes = await loadFixture("encryption", "PasswordSample-128bit.pdf");
    const pdf = await PDF.load(bytes, { decrypt: false });

    expect(await pdf.save()).toBe(bytes);
  });

  it("refuses a save that changes the document", async () => {
    const bytes = await loadFixture("encryption", "PasswordSample-128bit.pdf");
    const pdf = await PDF.load(bytes, { decrypt: false });

    pdf.setTitle("changed");

    await expect(pdf.save()).rejects.toThrow(/decrypt: false/);
    await expect(pdf.save({ incremental: true })).rejects.toThrow(/decrypt: false/);
  });

  it("refuses to change the protection", async () => {
    const bytes = await loadFixture("encryption", "PasswordSample-128bit.pdf");
    const pdf = await PDF.load(bytes, { decrypt: false });

    expect(() => pdf.removeProtection()).toThrow(
      /an encrypted document that was loaded with decrypt: false/,
    );

    pdf.setProtection({ userPassword: "new" });

    await expect(pdf.save()).rejects.toThrow(/decrypt: false/);
  });

  it("refuses to copy pages out of the document", async () => {
    const bytes = await loadFixture("encryption", "PasswordSample-128bit.pdf");
    const source = await PDF.load(bytes, { decrypt: false });

    await expect(source.extractPages([0])).rejects.toThrow(/decrypt: false/);
    await expect(PDF.create().copyPagesFrom(source, [0])).rejects.toThrow(/decrypt: false/);
    await expect(PDF.create().embedPage(source, 0)).rejects.toThrow(/decrypt: false/);
    await expect(PDF.merge([bytes, bytes], { decrypt: false })).rejects.toThrow(/decrypt: false/);
  });

  it("does not change the default load", async () => {
    const bytes = await loadFixture("encryption", "PasswordSample-128bit.pdf");
    const pdf = await PDF.load(bytes, { credentials: "user" });

    expect(pdf.isAuthenticated).toBe(true);
  });
});
