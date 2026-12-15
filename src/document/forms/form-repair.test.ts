import { PDF } from "#src/api/pdf";
import { PdfArray } from "#src/objects/pdf-array";
import { PdfDict } from "#src/objects/pdf-dict";
import { PdfName } from "#src/objects/pdf-name";
import { PdfNumber } from "#src/objects/pdf-number";
import { PdfRef } from "#src/objects/pdf-ref";
import { PdfString } from "#src/objects/pdf-string";
import { describe, expect, it } from "vitest";

const NAMES = ["insured", "policy_number", "remark"];

function rect(x: number, y: number): PdfArray {
  return new PdfArray([
    PdfNumber.of(x),
    PdfNumber.of(y),
    PdfNumber.of(x + 200),
    PdfNumber.of(y + 18),
  ]);
}

/** A merged field/widget dict, the shape generators that skip /Fields emit. */
function mergedTextWidget(name: string, y: number): PdfDict {
  return PdfDict.of({
    Type: PdfName.of("Annot"),
    Subtype: PdfName.of("Widget"),
    FT: PdfName.of("Tx"),
    T: PdfString.fromString(name),
    Rect: rect(60, y),
    F: PdfNumber.of(4),
    DA: PdfString.fromString("/Helv 10 Tf 0 g"),
  });
}

function acroFormOf(pdf: PDF): PdfDict {
  const acroForm = pdf.getCatalog().getDict("AcroForm", ref => pdf.getObject(ref));

  if (!acroForm) {
    throw new Error("fixture has no AcroForm");
  }

  return acroForm;
}

function widgetCount(pdf: PDF): number {
  const resolve = (ref: PdfRef) => pdf.getObject(ref);
  let count = 0;

  for (const page of pdf.getPages()) {
    for (const item of page.dict.getArray("Annots", resolve) ?? []) {
      const annot = item instanceof PdfRef ? resolve(item) : item;

      if (annot instanceof PdfDict && annot.getName("Subtype")?.value === "Widget") {
        count++;
      }
    }
  }

  return count;
}

/**
 * Widgets only in the page's /Annots, none with /P, and /Fields holding a
 * single stale off-page copy of one of them.
 */
async function annotsOnlyForm(): Promise<Uint8Array> {
  const pdf = PDF.create();
  const page = pdf.addPage({ size: "letter" });

  pdf.getOrCreateForm();

  const widgets = NAMES.map((name, i) => pdf.register(mergedTextWidget(name, 700 - i * 40)));
  page.dict.set("Annots", new PdfArray(widgets));

  const stale = mergedTextWidget(NAMES[0], 0);
  stale.set("Rect", rect(-500, -500));
  acroFormOf(pdf).set("Fields", new PdfArray([pdf.register(stale)]));

  return pdf.save();
}

/** A conformant form built by the library: fields with widget /Kids. */
async function conformantForm(): Promise<Uint8Array> {
  const pdf = PDF.create();
  const page = pdf.addPage({ size: "letter" });
  const form = pdf.getOrCreateForm();

  for (const [i, name] of NAMES.entries()) {
    const field = form.createTextField(name);
    page.drawField(field, { x: 60, y: 700 - i * 40, width: 220, height: 18 });
    field.setValue(`value ${i}`);
  }

  const agree = form.createCheckbox("agree");
  page.drawField(agree, { x: 60, y: 560, width: 14, height: 14 });
  agree.check();

  return pdf.save();
}

/** The conformant form with /Fields reduced to `keep` and every /P dropped. */
async function unlisted(keep: string[] = []): Promise<Uint8Array> {
  const pdf = await PDF.load(await conformantForm());
  const resolve = (ref: PdfRef) => pdf.getObject(ref);
  const acroForm = acroFormOf(pdf);
  const fields = acroForm.getArray("Fields", resolve) ?? new PdfArray([]);
  const kept = fields.toArray().filter(item => {
    const dict = item instanceof PdfRef ? resolve(item) : null;

    return dict instanceof PdfDict && keep.includes(dict.getString("T")?.asString() ?? "");
  });

  acroForm.set("Fields", new PdfArray(kept));

  for (const item of pdf.getPage(0)?.dict.getArray("Annots", resolve) ?? []) {
    const annot = item instanceof PdfRef ? resolve(item) : null;

    if (annot instanceof PdfDict) {
      annot.delete("P");
    }
  }

  return pdf.save();
}

describe("PDF.repairForm", () => {
  it("attaches widgets listed only in /Annots and prunes the stale off-page copy", async () => {
    const pdf = await PDF.load(await annotsOnlyForm());

    expect(pdf.getForm()?.getFieldNames()).toEqual([NAMES[0]]);

    expect(pdf.repairForm()).toEqual({ attached: 3, stamped: 3, pruned: 1 });
    expect(pdf.getForm()?.getFieldNames()).toEqual(NAMES);

    const page = pdf.getPage(0);

    for (const field of pdf.getForm()?.getFields() ?? []) {
      expect(field.acroField().getRef("P")).toBe(page?.ref);
    }
  });

  it("attaches the top of the /Parent chain for widgets under unlisted fields", async () => {
    const pdf = await PDF.load(await unlisted());

    expect(pdf.getForm()?.getFields()).toHaveLength(0);
    expect(pdf.repairForm()).toEqual({ attached: 4, stamped: 4, pruned: 0 });
    expect(pdf.getForm()?.getFieldNames()).toEqual([...NAMES, "agree"]);
    expect(pdf.getForm()?.getTextField("policy_number")?.getValue()).toBe("value 1");
    expect(pdf.getForm()?.getCheckbox("agree")?.isChecked()).toBe(true);
  });

  it("leaves fields /Fields already reaches alone and keeps their instances", async () => {
    const pdf = await PDF.load(await unlisted(["insured"]));
    const form = pdf.getForm();
    const insured = form?.getTextField("insured");

    expect(form?.getFields()).toHaveLength(1);
    expect(pdf.repairForm()).toEqual({ attached: 3, stamped: 4, pruned: 0 });
    expect(pdf.getForm()).toBe(form);
    expect(form?.getFields()).toHaveLength(4);
    expect(form?.getTextField("insured")).toBe(insured);
    expect(form?.acroForm().getFields()).toContain(insured);
  });

  /** The conformant form with an extra off-page widget `name` in /Fields. */
  async function withOffPageWidget(name: string, onPage = false): Promise<PDF> {
    const pdf = await PDF.load(await conformantForm());
    const stale = mergedTextWidget(name, 0);
    stale.set("Rect", rect(-500, -500));

    if (onPage) {
      stale.set("P", pdf.getPage(0)!.ref);
    }

    acroFormOf(pdf)
      .getArray("Fields", ref => pdf.getObject(ref))
      ?.push(pdf.register(stale));

    return pdf;
  }

  it("drops an off-page widget that duplicates a rendered field's name", async () => {
    const pdf = await withOffPageWidget(NAMES[1]);

    expect(pdf.repairForm()).toEqual({ attached: 0, stamped: 0, pruned: 1 });
    expect(pdf.getForm()?.getFieldNames()).toEqual([...NAMES, "agree"]);
  });

  it("keeps an unrendered field with a name of its own", async () => {
    const pdf = await withOffPageWidget("document_id");

    expect(pdf.repairForm()).toEqual({ attached: 0, stamped: 0, pruned: 0 });
    expect(pdf.getForm()?.getFieldNames()).toEqual([...NAMES, "agree", "document_id"]);
  });

  it("keeps a duplicate whose /P names a page that does not list it", async () => {
    const pdf = await withOffPageWidget(NAMES[1], true);

    expect(pdf.repairForm()).toEqual({ attached: 0, stamped: 0, pruned: 0 });
  });

  it("keeps a signed signature field, even an off-page duplicate", async () => {
    const pdf = await withOffPageWidget(NAMES[1]);
    const fields = acroFormOf(pdf).getArray("Fields", ref => pdf.getObject(ref));
    const last = fields?.at(fields.length - 1);
    const stale = last instanceof PdfRef ? pdf.getObject(last) : null;

    if (!fields || !(stale instanceof PdfDict)) {
      throw new Error("no off-page widget in /Fields");
    }

    stale.set("FT", PdfName.of("Sig"));
    stale.set("V", pdf.register(PdfDict.of({ Type: PdfName.of("Sig") })));

    expect(pdf.repairForm()).toEqual({ attached: 0, stamped: 0, pruned: 0 });
    expect(fields.length).toBe(NAMES.length + 2);

    // The same field with no signature in it is a stale copy like any other
    stale.delete("V");

    expect(pdf.repairForm()).toEqual({ attached: 0, stamped: 0, pruned: 1 });
  });

  it("terminates on a /Parent cycle", async () => {
    const pdf = PDF.create();
    const page = pdf.addPage({ size: "letter" });
    pdf.getOrCreateForm();

    const outer = PdfDict.of({ T: PdfString.fromString("outer") });
    const inner = PdfDict.of({ FT: PdfName.of("Tx"), T: PdfString.fromString("inner") });
    const widget = PdfDict.of({
      Type: PdfName.of("Annot"),
      Subtype: PdfName.of("Widget"),
      Rect: rect(60, 700),
    });
    const outerRef = pdf.register(outer);
    const innerRef = pdf.register(inner);
    const widgetRef = pdf.register(widget);

    widget.set("Parent", innerRef);
    inner.set("Parent", outerRef);
    inner.set("Kids", new PdfArray([widgetRef]));
    outer.set("Parent", innerRef);
    outer.set("Kids", new PdfArray([innerRef]));
    page.dict.set("Annots", new PdfArray([widgetRef]));

    expect(pdf.repairForm()).toEqual({ attached: 1, stamped: 1, pruned: 0 });
    expect(acroFormOf(pdf).getArray("Fields")?.toArray()).toEqual([outerRef]);
    expect(pdf.getForm()?.getFieldNames()).toEqual(["outer.inner"]);
  });

  it("does nothing without an AcroForm", async () => {
    const pdf = await PDF.load(await annotsOnlyForm());
    pdf.getCatalog().delete("AcroForm");
    const loaded = await PDF.load(await pdf.save());

    expect(loaded.repairForm()).toEqual({ attached: 0, stamped: 0, pruned: 0 });
    expect(loaded.hasChanges()).toBe(false);
    expect(loaded.hasForm()).toBe(false);
  });

  it("reports nothing on a conformant form and changes nothing", async () => {
    const bytes = await conformantForm();
    const pdf = await PDF.load(bytes);

    expect(pdf.repairForm()).toEqual({ attached: 0, stamped: 0, pruned: 0 });
    expect(pdf.hasChanges()).toBe(false);
    expect(await pdf.save({ incremental: true })).toEqual(bytes);
  });

  it("is idempotent", async () => {
    const pdf = await PDF.load(await annotsOnlyForm());

    pdf.repairForm();

    expect(pdf.repairForm()).toEqual({ attached: 0, stamped: 0, pruned: 0 });

    const reloaded = await PDF.load(await pdf.save({ incremental: true }));

    expect(reloaded.repairForm()).toEqual({ attached: 0, stamped: 0, pruned: 0 });
    expect(reloaded.getForm()?.getFieldNames()).toEqual(NAMES);
  });

  it("lets fill and flatten reach every repaired field", async () => {
    const unrepaired = await PDF.load(await annotsOnlyForm());
    unrepaired.getForm()?.fill({ insured: "Ada", policy_number: "P-1", remark: "none" });
    unrepaired.getForm()?.flatten();

    expect(widgetCount(await PDF.load(await unrepaired.save()))).toBe(3);

    const pdf = await PDF.load(await annotsOnlyForm());
    pdf.repairForm();
    pdf.getForm()?.fill({ insured: "Ada", policy_number: "P-1", remark: "none" });
    pdf.getForm()?.flatten();

    const flattened = await PDF.load(await pdf.save());
    const text = flattened.extractText()[0]?.text ?? "";

    expect(widgetCount(flattened)).toBe(0);
    expect(flattened.hasForm()).toBe(false);
    expect(text).toContain("Ada");
    expect(text).toContain("P-1");
    expect(text).toContain("none");
  });

  it("flattens repaired widget-under-field forms with their values", async () => {
    const pdf = await PDF.load(await unlisted());
    pdf.repairForm();
    pdf.flattenAll();

    const flattened = await PDF.load(await pdf.save());

    expect(widgetCount(flattened)).toBe(0);
    expect(flattened.extractText()[0]?.text).toContain("value 2");
  });
});

describe("broken forms without repairForm", () => {
  for (const [label, build] of [
    ["widgets only in /Annots", annotsOnlyForm],
    ["fields missing from /Fields", () => unlisted(["insured"])],
  ] as const) {
    it(`load, read and save leave ${label} byte-identical`, async () => {
      const bytes = await build();
      const pdf = await PDF.load(bytes);

      pdf.getForm()?.getFields();

      expect(pdf.hasChanges()).toBe(false);
      expect(await pdf.save()).toEqual(bytes);
      expect(await pdf.save({ incremental: true })).toEqual(bytes);

      const reloaded = await PDF.load(bytes);
      const fields = acroFormOf(reloaded).getArray("Fields", ref => reloaded.getObject(ref));

      expect(fields?.length).toBe(1);
    });
  }
});
