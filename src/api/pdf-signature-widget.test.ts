import { PDF } from "#src/api/pdf";
import { PdfArray } from "#src/objects/pdf-array";
import { PdfDict } from "#src/objects/pdf-dict";
import { PdfName } from "#src/objects/pdf-name";
import { PdfNumber } from "#src/objects/pdf-number";
import { PdfRef } from "#src/objects/pdf-ref";
import { PdfStream } from "#src/objects/pdf-stream";
import { PKCS7DetachedBuilder } from "#src/signatures/formats/pkcs7-detached";
import { P12Signer } from "#src/signatures/signers";
import { SignatureError, type TimestampAuthority } from "#src/signatures/types";
import { hashData } from "#src/signatures/utils";
import { PinnedKeyVerifier } from "#src/signatures/verifiers";
import { fakeTimestampAuthority, issueCertificate } from "#src/test-pki";
import { loadFixture } from "#src/test-utils";
import { beforeAll, describe, expect, it } from "vitest";

let signer: P12Signer;
let tsa: TimestampAuthority;
let base: Uint8Array;

const RECT = [10, 20, 110, 60];
const nums = (values: number[]) => new PdfArray(values.map(n => PdfNumber.of(n)));

beforeAll(async () => {
  signer = await P12Signer.create(
    await loadFixture("certificates", "test-signer-aes256.p12"),
    "test123",
  );
  tsa = fakeTimestampAuthority(await issueCertificate("Test TSA", { timeStamping: true }));
  base = await loadFixture("basic", "rot0.pdf");
});

function visibleWidget(pdf: PDF, extra: Record<string, PdfRef>): PdfDict {
  const form = new PdfStream(
    [
      ["Type", PdfName.of("XObject")],
      ["Subtype", PdfName.of("Form")],
      ["BBox", nums([0, 0, 100, 40])],
    ],
    new TextEncoder().encode("0.9 g 0 0 100 40 re f"),
  );
  const ap = PdfDict.of({ N: pdf.context.registry.register(form) });
  const dict = PdfDict.of({
    Type: PdfName.of("Annot"),
    Subtype: PdfName.of("Widget"),
    F: PdfNumber.of(4),
    Rect: nums(RECT),
    P: pdf.context.pages.getPage(1)!,
    AP: ap,
  });

  for (const [key, value] of Object.entries(extra)) {
    dict.set(key, value);
  }

  return dict;
}

/** Two pages and an unsigned field with a visible widget, as a form tool writes it. */
async function withVisibleField(kind: "merged" | "kids"): Promise<Uint8Array> {
  const pdf = await PDF.load(base);

  pdf.addPage();

  const field = pdf.getOrCreateForm().createSignatureField("Box");
  const fieldDict = field.getDict();
  const fieldRef = field.getRef()!;
  const page = pdf.getPage(1)!;

  if (kind === "merged") {
    for (const [key, value] of visibleWidget(pdf, {})) {
      fieldDict.set(key.value, value);
    }

    fieldDict.delete("Kids");
    page.dict.set("Annots", new PdfArray([fieldRef]));
  } else {
    const kidRef = pdf.context.registry.register(visibleWidget(pdf, { Parent: fieldRef }));

    fieldDict.set("Kids", new PdfArray([kidRef]));
    page.dict.set("Annots", new PdfArray([kidRef]));
  }

  return pdf.save();
}

/** The widget dict that holds the visible entries: the field itself, or its first kid. */
function widgetOf(pdf: PDF, name: string): PdfDict {
  const field = pdf
    .getForm()
    ?.getFields()
    .find(f => f.name === name);
  const dict = field!.getDict();
  const resolve = pdf.context.registry.resolve.bind(pdf.context.registry);
  const kid = dict.getArray("Kids", resolve)?.at(0, resolve);

  return kid instanceof PdfDict ? kid : dict;
}

function expectUntouched(widget: PdfDict, pdf: PDF): void {
  const rect = widget.getArray("Rect")?.toArray();

  expect(rect).toEqual(RECT.map(n => PdfNumber.of(n)));
  expect(widget.getNumber("F")?.value).toBe(4);
  expect(widget.get("P")).toEqual(pdf.context.pages.getPage(1));
  expect(widget.getDict("AP")?.has("N")).toBe(true);
}

describe("an existing field with a visible widget", () => {
  for (const kind of ["merged", "kids"] as const) {
    it(`sign() keeps /Rect, /F, /P and /AP (${kind})`, async () => {
      const input = await withVisibleField(kind);
      const { bytes } = await (await PDF.load(input)).sign({ signer, fieldName: "Box" });
      const signed = await PDF.load(bytes);

      expectUntouched(widgetOf(signed, "Box"), signed);
      expect(
        signed
          .getForm()
          ?.getFields()
          .find(f => f.name === "Box")
          ?.getDict()
          .has("V"),
      ).toBe(true);
      expect(await new PinnedKeyVerifier([signer.certificate]).verify(bytes)).not.toBeNull();
    });

    it(`addTimestamp() keeps /Rect, /F, /P and /AP (${kind})`, async () => {
      const input = await withVisibleField(kind);
      const { bytes } = await (
        await PDF.load(input)
      ).addTimestamp({ timestampAuthority: tsa, fieldName: "Box" });
      const stamped = await PDF.load(bytes);

      expectUntouched(widgetOf(stamped, "Box"), stamped);
      expect(new TextDecoder().decode(bytes)).toContain("/Type /DocTimeStamp");
    });
  }

  it("keeps the widget kids on the page", async () => {
    const input = await withVisibleField("kids");
    const { bytes } = await (await PDF.load(input)).sign({ signer, fieldName: "Box" });
    const annots = (await PDF.load(bytes)).getPage(1)!.dict.getArray("Annots");

    expect(annots?.length).toBe(1);
  });

  it("rejects an appearance option", async () => {
    const input = await withVisibleField("merged");
    const call = (await PDF.load(input)).sign({
      signer,
      fieldName: "Box",
      appearance: { rect: [0, 0, 5, 5] },
    });

    await expect(call).rejects.toThrow(/already has a widget/);
  });
});

describe("a new field with an appearance", () => {
  async function twoPages(): Promise<PDF> {
    const pdf = await PDF.load(base);

    pdf.addPage();

    return PDF.load(await pdf.save());
  }

  it("sign() puts the widget on the page with the rect and the appearance", async () => {
    const pdf = await twoPages();
    const { bytes } = await pdf.sign({
      signer,
      fieldName: "Seal",
      appearance: { page: 1, rect: [110, 60, 10, 20], content: "0 g 0 0 100 40 re f" },
    });
    const signed = await PDF.load(bytes);
    const widget = widgetOf(signed, "Seal");

    expect(widget.getArray("Rect")?.toArray()).toEqual(RECT.map(n => PdfNumber.of(n)));
    expect(widget.get("P")).toEqual(signed.context.pages.getPage(1));
    expect(widget.getNumber("F")?.value).toBe(4);
    expect(signed.getPage(1)!.dict.getArray("Annots")?.length).toBe(1);
    expect(signed.getPage(0)!.dict.getArray("Annots")?.length ?? 0).toBe(0);

    const resolve = signed.context.registry.resolve.bind(signed.context.registry);
    const stream = widget.getDict("AP")?.get("N", resolve);

    expect(stream).toBeInstanceOf(PdfStream);

    expect((stream as PdfStream).getArray("BBox")?.toArray()).toEqual(
      [0, 0, 100, 40].map(n => PdfNumber.of(n)),
    );
    expect(new TextDecoder().decode((stream as PdfStream).getDecodedData())).toBe(
      "0 g 0 0 100 40 re f",
    );
    expect(await new PinnedKeyVerifier([signer.certificate]).verify(bytes)).not.toBeNull();
  });

  it("sign() without an appearance stays invisible", async () => {
    const { bytes } = await (await twoPages()).sign({ signer, fieldName: "Seal" });
    const signed = await PDF.load(bytes);
    const widget = widgetOf(signed, "Seal");

    expect(widget.getArray("Rect")?.toArray()).toEqual([0, 0, 0, 0].map(n => PdfNumber.of(n)));
    expect(widget.getNumber("F")?.value).toBe(132);
    expect(widget.has("AP")).toBe(false);
  });

  it("without content it writes no /AP", async () => {
    const { bytes } = await (
      await twoPages()
    ).sign({
      signer,
      fieldName: "Seal",
      appearance: { rect: [0, 0, 50, 50] },
    });

    expect(widgetOf(await PDF.load(bytes), "Seal").has("AP")).toBe(false);
  });

  it("addTimestamp() places a timestamp field with the rect", async () => {
    const { bytes } = await (
      await twoPages()
    ).addTimestamp({
      timestampAuthority: tsa,
      appearance: { page: 1, rect: RECT as [number, number, number, number] },
    });
    const stamped = await PDF.load(bytes);
    const field = stamped.getForm()?.getSignatureFields()[0]!;

    expect(field.getDict().getArray("Rect")?.toArray()).toEqual(RECT.map(n => PdfNumber.of(n)));
    expect(field.getDict().get("P")).toEqual(stamped.context.pages.getPage(1));
  });

  it("prepareSignature() places the widget", async () => {
    const prepared = await (
      await twoPages()
    ).prepareSignature({
      fieldName: "Seal",
      appearance: { page: 1, rect: RECT as [number, number, number, number] },
    });
    const widget = widgetOf(await PDF.load(prepared.bytes), "Seal");

    expect(widget.getArray("Rect")?.toArray()).toEqual(RECT.map(n => PdfNumber.of(n)));
  });

  it("the cms form places the widget, and sigFlags keep works", async () => {
    const input = await twoPages();
    const dict = input.getOrCreateForm().acroForm().getDict();

    dict.set("SigFlags", PdfNumber.of(0));

    const { bytes } = await (
      await PDF.load(await input.save())
    ).sign({
      fieldName: "Seal",
      sigFlags: "keep",
      appearance: { page: 1, rect: RECT as [number, number, number, number] },
      cms: async covered =>
        (
          await new PKCS7DetachedBuilder().create({
            signer,
            documentHash: await hashData(covered, "SHA-256"),
            digestAlgorithm: "SHA-256",
            signingTime: new Date(),
          })
        ).toDER(),
    });
    const signed = await PDF.load(bytes);

    expect(widgetOf(signed, "Seal").getArray("Rect")?.toArray()).toEqual(
      RECT.map(n => PdfNumber.of(n)),
    );
    expect(signed.getOrCreateForm().acroForm().getDict().getNumber("SigFlags")?.value).toBe(0);
    expect(await new PinnedKeyVerifier([signer.certificate]).verify(bytes)).not.toBeNull();
  });

  it("sets /SigFlags 3 by default", async () => {
    const { bytes } = await (
      await twoPages()
    ).sign({
      signer,
      appearance: { rect: [0, 0, 50, 50] },
    });

    expect(
      (await PDF.load(bytes)).getOrCreateForm().acroForm().getDict().getNumber("SigFlags")?.value,
    ).toBe(3);
  });

  it("rejects a page that does not exist, and a bad rect, before it changes the PDF", async () => {
    const pdf = await twoPages();

    await expect(pdf.sign({ signer, appearance: { page: 5, rect: [0, 0, 1, 1] } })).rejects.toThrow(
      SignatureError,
    );
    await expect(pdf.sign({ signer, appearance: { rect: [0, 0, Number.NaN, 1] } })).rejects.toThrow(
      /four finite numbers/,
    );
    expect(pdf.getForm()?.getSignatureFields() ?? []).toHaveLength(0);
  });
});
