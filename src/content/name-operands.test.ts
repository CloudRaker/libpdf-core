import { PDF } from "#src/api/pdf";
import { parseDAString } from "#src/document/forms/appearance-utils";
import { PdfDict } from "#src/objects/pdf-dict";
import { PdfName } from "#src/objects/pdf-name";
import { describe, expect, it } from "vitest";

import { Op, Operator } from "./operators";

const asLatin1 = (bytes: Uint8Array) => String.fromCharCode(...bytes);

/** A page with one Helvetica font under the resource name `name` (one character for each byte). */
function pageWithFont(name: string) {
  const pdf = PDF.create();
  const page = pdf.addPage();
  const helvetica = PdfDict.of({
    Type: PdfName.of("Font"),
    Subtype: PdfName.of("Type1"),
    BaseFont: PdfName.of("Helvetica"),
    Encoding: PdfName.of("WinAnsiEncoding"),
  });

  page.getResources().set("Font", new PdfDict([[PdfName.ofBytes(name), helvetica]]));

  return { pdf, page };
}

describe("name operands", () => {
  it("escapes each byte of a name operand", () => {
    expect(Operator.of(Op.SetFont, "/F\xe9", 12).toString()).toBe("/F#E9 12 Tf");
    expect(Operator.of(Op.SetFont, "/F(1)", 12).toString()).toBe("/F#281#29 12 Tf");
    expect(Operator.of(Op.SetFont, "/F1", 12).toString()).toBe("/F1 12 Tf");
  });

  it.each([
    ["Latin-1", "F\xe9", "/F#E9 "],
    ["GBK", "\xcb\xce\xcc\xe5", "/#CB#CE#CC#E5 "],
    ["delimiter", "F(", "/F#28 "],
  ])("keeps the bytes of an existing %s font resource name", async (_, name, written) => {
    const { pdf, page } = pageWithFont(name);

    page.drawText("Hello", { font: "Helvetica", x: 10, y: 10 });

    const bytes = await pdf.save({ compressStreams: false });

    expect(asLatin1(bytes)).toContain(`${written}12 Tf`);

    const saved = await PDF.load(bytes);

    expect(saved.getPage(0)?.extractText().text).toContain("Hello");
  });

  it("reads a /DA font name as its bytes", () => {
    expect(parseDAString("/F#E9 12 Tf 0 g").fontName).toBe("/F\xe9");
    expect(parseDAString("/Helv 0 Tf 0 g").fontName).toBe("/Helv");
  });
});
