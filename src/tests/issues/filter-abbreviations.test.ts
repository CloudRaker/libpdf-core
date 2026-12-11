/**
 * Streams may name their filters with the abbreviations of the inline image
 * table (/Fl, /A85, ...). Other readers accept them in every stream.
 */

import { PDF } from "#src/api/pdf";
import { DecodeLimitError } from "#src/filters/decode-limit";
import { loadFixture } from "#src/test-utils";
import { describe, expect, it } from "vitest";

describe("abbreviated filter names", () => {
  it("extracts text from a content stream tagged /Fl", async () => {
    const pdf = await PDF.load(await loadFixture("filter", "abbreviated-fl.pdf"));

    expect(pdf.getPage(0)?.extractText().text).toContain("Hello Flate");
  });

  it("extracts text from a content stream tagged [/AHx /Fl]", async () => {
    const pdf = await PDF.load(await loadFixture("filter", "abbreviated-ahx-fl.pdf"));

    expect(pdf.getPage(0)?.extractText().text).toContain("Hello Flate");
  });

  it("keeps the stream decodable after a save", async () => {
    const pdf = await PDF.load(await loadFixture("filter", "abbreviated-fl.pdf"));

    // An unchanged document saves as its original bytes
    pdf.setTitle("saved");

    const saved = await PDF.load(await pdf.save());

    expect(saved.getPage(0)?.extractText().text).toContain("Hello Flate");
  });

  it("applies maxDecodedStreamBytes", async () => {
    const bytes = await loadFixture("filter", "abbreviated-fl.pdf");
    const pdf = await PDF.load(bytes, { maxDecodedStreamBytes: 1024 });

    expect(() => pdf.getPage(0)?.extractText()).toThrow(DecodeLimitError);
  });
});
