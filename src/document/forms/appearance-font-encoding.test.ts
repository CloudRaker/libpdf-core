import { PDF } from "#src/api/pdf";
import { PdfDict } from "#src/objects/pdf-dict";
import { PdfName } from "#src/objects/pdf-name";
import { PdfRef } from "#src/objects/pdf-ref";
import { PdfStream } from "#src/objects/pdf-stream";
import { describe, expect, it } from "vitest";

const VALUE = "Montréal — l’été";

// WinAnsi codes: é = E9, em dash = 97, right single quote = 92
const VALUE_WIN_ANSI = "4D6F6E7472E9616C2097206C92E974E9";

async function buildForm(configureDR: (pdf: PDF, acroForm: PdfDict) => void): Promise<Uint8Array> {
  const pdf = PDF.create();
  const page = pdf.addPage();
  const form = pdf.getOrCreateForm();
  const field = form.createTextField("city", { fontSize: 12 });

  page.drawField(field, { x: 50, y: 700, width: 300, height: 24 });

  configureDR(pdf, acroFormDict(pdf));

  return pdf.save();
}

function acroFormDict(pdf: PDF): PdfDict {
  const resolve = (ref: PdfRef) => pdf.getObject(ref);
  const acroForm = pdf.getCatalog().getDict("AcroForm", resolve);

  if (!acroForm) {
    throw new Error("AcroForm missing");
  }

  return acroForm;
}

function helveticaDict(withEncoding: boolean): PdfDict {
  const dict = PdfDict.of({
    Type: PdfName.of("Font"),
    Subtype: PdfName.of("Type1"),
    BaseFont: PdfName.of("Helvetica"),
  });

  if (withEncoding) {
    dict.set("Encoding", PdfName.of("WinAnsiEncoding"));
  }

  return dict;
}

function resolver(pdf: PDF) {
  return (ref: PdfRef) => pdf.getObject(ref);
}

function latin1(bytes: Uint8Array): string {
  return Array.from(bytes, byte => String.fromCharCode(byte)).join("");
}

function shownHex(stream: PdfStream): string {
  const content = latin1(stream.getDecodedData());
  const match = content.match(/<([0-9A-Fa-f]*)>\s*Tj/);

  if (!match) {
    throw new Error(`No hex Tj in appearance: ${content}`);
  }

  return match[1].toUpperCase();
}

function appearanceOf(pdf: PDF, fieldName: string): PdfStream {
  const field = pdf.getForm()?.getTextField(fieldName);
  const appearance = field?.getWidgets()[0]?.getNormalAppearance();

  if (!appearance) {
    throw new Error("No appearance");
  }

  return appearance;
}

function fontOf(pdf: PDF, stream: PdfStream, name: string): PdfDict {
  const resolve = resolver(pdf);
  const font = stream
    .getDict("Resources", resolve)
    ?.getDict("Font", resolve)
    ?.getDict(name, resolve);

  if (!font) {
    throw new Error(`Font ${name} missing from appearance resources`);
  }

  return font;
}

function serialize(pdf: PDF, dict: PdfDict): string {
  const entries: string[] = [];

  for (const key of dict.keys()) {
    entries.push(`${key.value}=${String(dict.get(key, resolver(pdf)))}`);
  }

  return entries.sort().join(";");
}

describe("appearance font encoding", () => {
  describe("form with no /DR", () => {
    async function load(): Promise<PDF> {
      const bytes = await buildForm((_pdf, acroForm) => acroForm.delete("DR"));

      return PDF.load(bytes);
    }

    it("declares WinAnsiEncoding on the fallback font and shows WinAnsi codes", async () => {
      const pdf = await load();

      pdf.getForm()?.getTextField("city")?.setValue(VALUE);

      const appearance = appearanceOf(pdf, "city");
      const font = fontOf(pdf, appearance, "Helv");

      expect(font.getName("BaseFont")?.value).toBe("Helvetica");
      expect(font.getName("Encoding")?.value).toBe("WinAnsiEncoding");
      expect(shownHex(appearance)).toBe(VALUE_WIN_ANSI);
    });

    it("keeps the encoding and codes after flatten and save", async () => {
      const pdf = await load();
      const form = pdf.getForm();

      form?.getTextField("city")?.setValue(VALUE);
      form?.flatten();

      const reloaded = await PDF.load(await pdf.save());
      const resolve = resolver(reloaded);
      const page = reloaded.getPage(0);
      const xobjects = page?.dict.getDict("Resources", resolve)?.getDict("XObject", resolve);

      expect(xobjects).toBeDefined();

      const found: { font: PdfDict; hex: string }[] = [];

      for (const key of xobjects?.keys() ?? []) {
        const xobject = xobjects?.get(key, resolve);

        if (!(xobject instanceof PdfStream)) {
          continue;
        }

        const nested = xobject.getDict("Resources", resolve)?.getDict("XObject", resolve);
        const streams = [xobject];

        for (const nestedKey of nested?.keys() ?? []) {
          const inner = nested?.get(nestedKey, resolve);

          if (inner instanceof PdfStream) {
            streams.push(inner);
          }
        }

        for (const stream of streams) {
          const font = stream
            .getDict("Resources", resolve)
            ?.getDict("Font", resolve)
            ?.getDict("Helv", resolve);

          if (font) {
            found.push({ font, hex: shownHex(stream) });
          }
        }
      }

      expect(found).toHaveLength(1);
      expect(found[0].font.getName("Encoding")?.value).toBe("WinAnsiEncoding");
      expect(found[0].hex).toBe(VALUE_WIN_ANSI);
    });

    it("encodes typographic punctuation through WinAnsi, not PDFDocEncoding", async () => {
      const pdf = await load();

      pdf.getForm()?.getTextField("city")?.setValue("—’“”€Œ…");

      // PDFDocEncoding would give 84 90 8D 8E A0 96 83
      expect(shownHex(appearanceOf(pdf, "city"))).toBe("97929394808C85");
    });

    it("writes nothing on load and save without filling", async () => {
      const bytes = await buildForm((_pdf, acroForm) => acroForm.delete("DR"));
      const pdf = await PDF.load(bytes);

      pdf.getForm()?.getFields();

      const saved = await pdf.save({ incremental: true });

      expect(saved).toEqual(bytes);
    });
  });

  describe("form created by the library", () => {
    it("declares WinAnsiEncoding on its /DR Helvetica and fills through it", async () => {
      const pdf = await PDF.load(await buildForm(() => {}));
      const resolve = resolver(pdf);
      const drFont = acroFormDict(pdf)
        .getDict("DR", resolve)
        ?.getDict("Font", resolve)
        ?.getDict("Helv", resolve);

      expect(drFont?.getName("Encoding")?.value).toBe("WinAnsiEncoding");

      pdf.getForm()?.getTextField("city")?.setValue(VALUE);

      const appearance = appearanceOf(pdf, "city");

      expect(fontOf(pdf, appearance, "Helv")).toBe(drFont);
      expect(shownHex(appearance)).toBe(VALUE_WIN_ANSI);
    });
  });

  describe("form whose /DR holds the font inline", () => {
    it("reuses the inline dict as is instead of a bare Helvetica", async () => {
      const timesInline = PdfDict.of({
        Type: PdfName.of("Font"),
        Subtype: PdfName.of("Type1"),
        BaseFont: PdfName.of("Times-Roman"),
        Encoding: PdfName.of("WinAnsiEncoding"),
      });

      const bytes = await buildForm((_pdf, acroForm) => {
        acroForm.set("DR", PdfDict.of({ Font: PdfDict.of({ Helv: timesInline }) }));
      });
      const pdf = await PDF.load(bytes);
      const resolve = resolver(pdf);
      const drFont = acroFormDict(pdf)
        .getDict("DR", resolve)
        ?.getDict("Font", resolve)
        ?.getDict("Helv", resolve);

      if (!drFont) {
        throw new Error("inline font missing");
      }

      const before = serialize(pdf, drFont);

      pdf.getForm()?.getTextField("city")?.setValue(VALUE);

      const appearance = appearanceOf(pdf, "city");
      const used = fontOf(pdf, appearance, "Helv");

      expect(serialize(pdf, drFont)).toBe(before);
      expect(used.getName("BaseFont")?.value).toBe("Times-Roman");
      expect(shownHex(appearance)).toBe(VALUE_WIN_ANSI);
    });
  });

  describe("form whose /DR already has the font", () => {
    for (const withEncoding of [true, false]) {
      it(`leaves the /DR font untouched (${withEncoding ? "with" : "without"} /Encoding)`, async () => {
        let fontRef: PdfRef | undefined;

        const bytes = await buildForm((pdf, acroForm) => {
          fontRef = pdf.context.registry.register(helveticaDict(withEncoding));
          acroForm.set("DR", PdfDict.of({ Font: PdfDict.of({ Helv: fontRef }) }));
        });

        if (!fontRef) {
          throw new Error("font not registered");
        }

        const pdf = await PDF.load(bytes);
        const resolve = resolver(pdf);
        const drFont = acroFormDict(pdf)
          .getDict("DR", resolve)
          ?.getDict("Font", resolve)
          ?.get("Helv");

        expect(drFont).toBeInstanceOf(PdfRef);

        const ref = drFont as PdfRef;
        const fontDict = pdf.getObject(ref) as PdfDict;
        const before = serialize(pdf, fontDict);

        pdf.getForm()?.getTextField("city")?.setValue(VALUE);

        expect(serialize(pdf, fontDict)).toBe(before);
        expect(fontDict.has("Encoding")).toBe(withEncoding);
        expect(shownHex(appearanceOf(pdf, "city"))).toBe(VALUE_WIN_ANSI);

        const saved = await pdf.save({ incremental: true });
        const appended = latin1(saved.subarray(bytes.length));

        expect(appended).not.toMatch(
          new RegExp(`(^|\\s)${ref.objectNumber} ${ref.generation} obj`),
        );

        const appearance = appearanceOf(pdf, "city");
        const used = appearance
          .getDict("Resources", resolve)
          ?.getDict("Font", resolve)
          ?.get("Helv");

        if (withEncoding) {
          // The document's own WinAnsi font is reused as is
          expect(used).toBeInstanceOf(PdfRef);
          expect((used as PdfRef).objectNumber).toBe(ref.objectNumber);
        } else {
          // StandardEncoding cannot show é, so the appearance gets its own WinAnsi Helvetica
          expect(used).toBeInstanceOf(PdfDict);
          expect((used as PdfDict).getName("Encoding")?.value).toBe("WinAnsiEncoding");
        }
      });
    }
  });
});
