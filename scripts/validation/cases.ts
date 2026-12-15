/**
 * The PDFs that scripts/validation/check.ts writes with the library and then
 * checks with independent tools. One case for each write path.
 */

import { readFile } from "node:fs/promises";

import { CryptoKeySigner, ops, PDF, rgb, type SaveOptions, type Signer } from "../../src/index.ts";
import {
  createTsaChain,
  fakeRevocationProvider,
  fakeTimestampAuthority,
  issueCertificate,
} from "../../src/test-pki.ts";

export interface Output {
  bytes: Uint8Array;
  /** Opens the output, when it is encrypted */
  password?: string;
  /** For the signature checkers */
  signed?: {
    /** Trust anchors, DER */
    trusted: Uint8Array[];
    /** The format that EU DSS must report for each signature, in document order */
    formats: string[];
    /** The number of document timestamps */
    timestamps?: number;
  };
}

export interface Case {
  name: string;
  /** The fixture that the output comes from. Its own problems do not count. */
  base?: string;
  basePassword?: string;
  /**
   * Problems that are expected, as a part of the line "<checker>: <problem>",
   * with the reason.
   */
  expected?: Record<string, string>;
  make: () => Promise<Uint8Array | Output>;
}

const fixture = async (path: string) => new Uint8Array(await readFile(`fixtures/${path}`));
const load = async (path: string) => PDF.load(await fixture(path));

const ROT0 = "basic/rot0.pdf";
const FORM = "forms/sample_form.pdf";

const PADES = {
  ETSI_PAdES:
    "PAdES entries (ETSI.CAdES.detached, ETSI.RFC3161, DocTimeStamp, DSS, VRI) are in the model's extension ETSI_PAdES, which the checker does not enable.",
};
const AES256_REASON =
  "AES-256 (V 5, R 6, AESV3) is PDF 2.0, or the Adobe extension level 3 that the checker does not enable.";
const AES256 = {
  "arlington: AEncryptionStandard": AES256_REASON,
  "arlington: ACryptFilter": AES256_REASON,
};

/** A case on a new document */
function created(name: string, build: (pdf: PDF) => Promise<void> | void): Case {
  return {
    name,
    make: async () => {
      const pdf = PDF.create();

      await build(pdf);

      return pdf.save();
    },
  };
}

/** A case on a fixture: load, change, save */
function changed(
  name: string,
  base: string,
  change: (pdf: PDF) => Promise<void> | void,
  options: { save?: SaveOptions; expected?: Record<string, string>; password?: string } = {},
): Case {
  return {
    name,
    base,
    expected: options.expected,
    make: async () => {
      const pdf = await load(base);

      await change(pdf);

      return { bytes: await pdf.save(options.save), password: options.password };
    },
  };
}

/** A self-signed signer: its certificate is the trust anchor, so no revocation data is necessary */
async function testSigner() {
  const certificate = await issueCertificate("libpdf validation", { documentSigning: true });

  return {
    trusted: [certificate.der],
    signer: new CryptoKeySigner(certificate.keys.privateKey, certificate.der, "EC", "ECDSA"),
  };
}

/** A signer under a root, with a timestamp authority and revocation data for both chains */
async function testPki() {
  const root = await issueCertificate("libpdf validation root", { ca: true });
  const leaf = await issueCertificate("libpdf validation signer", {
    issuer: root,
    documentSigning: true,
  });
  const tsa = await createTsaChain();

  return {
    trusted: [root.der, tsa.root.der],
    signer: new CryptoKeySigner(leaf.keys.privateKey, leaf.der, "EC", "ECDSA", [root.der]),
    timestampAuthority: fakeTimestampAuthority(tsa.tsa, [tsa.tsa, tsa.ca]),
    revocationProvider: fakeRevocationProvider([root, tsa.root, tsa.ca]),
  };
}

const derOfPem = (text: string) =>
  new Uint8Array(Buffer.from(text.replaceAll(/-----[^-]+-----|\s/g, ""), "base64"));

/**
 * A signer with the ML-DSA-65 key that scripts/validation/run.sh makes with
 * OpenSSL. WebCrypto signs: the library has no local ML-DSA signer.
 */
async function mlDsaSigner(): Promise<{ trusted: Uint8Array[]; signer: Signer }> {
  const certificate = derOfPem(await readFile(".validation/pki/mldsa.crt", "utf8"));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    derOfPem(await readFile(".validation/pki/mldsa.key", "utf8")),
    { name: "ML-DSA-65" },
    false,
    ["sign"],
  );

  return {
    trusted: [certificate],
    signer: {
      certificate,
      certificateChain: [],
      keyType: "ML-DSA",
      signatureAlgorithm: "ML-DSA-65",
      sign: async data =>
        new Uint8Array(await crypto.subtle.sign({ name: "ML-DSA-65" }, key, data.slice())),
    },
  };
}

const drawing: Case[] = [
  created("empty-page", pdf => {
    pdf.addPage();
  }),
  created("page-sizes-and-rotation", pdf => {
    pdf.addPage({ size: "a4" });
    pdf.addPage({ size: "letter", orientation: "landscape" });
    pdf.addPage({ width: 300, height: 200 }).setRotation(90);
  }),
  created("text-standard-fonts", pdf => {
    const page = pdf.addPage();

    page.drawText("Helvetica", { x: 50, y: 750, size: 18 });
    page.drawText("Times", { x: 50, y: 720, size: 18, font: "Times-Roman" });
    page.drawText("Courier bold", { x: 50, y: 690, size: 18, font: "Courier-Bold" });
    page.drawText("Symbols", { x: 50, y: 660, size: 18, font: "ZapfDingbats" });
    page.drawText("Wrapped text that goes over more than one line of the page", {
      x: 50,
      y: 620,
      size: 12,
      maxWidth: 120,
      color: rgb(0.8, 0.1, 0.1),
    });
  }),
  created("shapes-and-paths", pdf => {
    const page = pdf.addPage();

    page.drawRectangle({
      x: 50,
      y: 650,
      width: 100,
      height: 60,
      color: rgb(0.9, 0.9, 0.2),
      borderColor: rgb(0, 0, 0),
      borderWidth: 2,
      opacity: 0.5,
    });
    page.drawLine({ start: { x: 50, y: 600 }, end: { x: 250, y: 600 }, thickness: 3 });
    page.drawCircle({ x: 100, y: 520, radius: 40, color: rgb(0.2, 0.4, 0.9) });
    page.drawEllipse({ x: 250, y: 520, xRadius: 60, yRadius: 30, borderColor: rgb(0, 0, 0) });
    page.drawSvgPath("M 10 10 L 100 10 L 100 100 Z", { x: 300, y: 700, color: rgb(0, 0.6, 0) });
    page.drawPath().moveTo(50, 400).lineTo(150, 400).curveTo(180, 430, 200, 380, 250, 400).stroke();
  }),
  created("images", async pdf => {
    const page = pdf.addPage();

    page.drawImage(pdf.embedPng(await fixture("images/green-circle-alpha.png")), {
      x: 50,
      y: 600,
      width: 100,
      height: 100,
    });
    page.drawImage(pdf.embedPng(await fixture("images/blue-rectangle.png")), { x: 200, y: 600 });
    page.drawImage(pdf.embedJpeg(await fixture("images/gradient.jpg")), { x: 50, y: 400 });
    page.drawImage(pdf.embedImage(await fixture("images/sample.jpg")), {
      x: 200,
      y: 400,
      width: 100,
      height: 100,
      rotate: { angle: 30 },
    });
  }),
  created("shadings-patterns-extgstate", async pdf => {
    const page = pdf.addPage();
    const axial = pdf.createAxialShading({
      coords: [0, 0, 200, 0],
      stops: [
        { offset: 0, color: rgb(1, 0, 0) },
        { offset: 1, color: rgb(0, 0, 1) },
      ],
    });
    const radial = pdf.createRadialShading({
      coords: [100, 100, 0, 100, 100, 80],
      stops: [
        { offset: 0, color: rgb(1, 1, 0) },
        { offset: 1, color: rgb(0, 0.5, 0) },
      ],
    });
    const gradient = pdf.createLinearGradient({
      angle: 45,
      length: 200,
      stops: [
        { offset: 0, color: rgb(0, 0, 0) },
        { offset: 1, color: rgb(1, 1, 1) },
      ],
    });

    page.drawRectangle({
      x: 50,
      y: 650,
      width: 200,
      height: 80,
      pattern: pdf.createShadingPattern({ shading: axial }),
    });
    page.drawRectangle({
      x: 50,
      y: 500,
      width: 200,
      height: 120,
      pattern: pdf.createShadingPattern({ shading: radial }),
    });
    page.drawRectangle({
      x: 300,
      y: 650,
      width: 200,
      height: 80,
      pattern: pdf.createShadingPattern({ shading: gradient }),
    });
    page.drawRectangle({
      x: 300,
      y: 500,
      width: 200,
      height: 120,
      pattern: pdf.createImagePattern({
        image: pdf.embedPng(await fixture("images/blue-rectangle.png")),
        width: 20,
        height: 20,
      }),
    });

    const extGState = page.registerExtGState(
      pdf.createExtGState({ fillOpacity: 0.4, strokeOpacity: 0.6, blendMode: "Multiply" }),
    );
    const form = page.registerXObject(
      pdf.createFormXObject({ bbox: { x: 0, y: 0, width: 50, height: 50 }, operators: [] }),
    );

    const tiling = page.registerPattern(
      pdf.createTilingPattern({
        bbox: { x: 0, y: 0, width: 10, height: 10 },
        xStep: 10,
        yStep: 10,
        operators: [ops.setNonStrokingRGB(0.8, 0.8, 0.8), ops.rectangle(0, 0, 5, 5), ops.fill()],
      }),
    );

    page.drawOperators([
      ops.pushGraphicsState(),
      ops.setGraphicsState(extGState),
      ops.paintXObject(form),
      ops.popGraphicsState(),
    ]);
    void tiling;
  }),
];

const fonts: Case[] = [
  ...(
    [
      ["ttf", "fonts/ttf/DejaVuSans.ttf"],
      ["otf", "fonts/otf/FoglihtenNo07.otf"],
      ["variable", "fonts/variable/Caveat-Variable.ttf"],
    ] as const
  ).flatMap(([kind, path]) =>
    [false, true].map((subsetFonts): Case => ({
      name: `font-${kind}${subsetFonts ? "-subset" : ""}`,
      make: async () => {
        const pdf = PDF.create();
        const font = pdf.embedFont(await fixture(path));

        pdf.addPage().drawText("Embedded font: Zażółć gęślą jaźń", { x: 50, y: 700, font });

        return pdf.save({ subsetFonts });
      },
    })),
  ),
];

const metadata: Case[] = [
  created("info-and-language", pdf => {
    pdf.addPage();
    pdf.setTitle("Arlington check", { showInWindowTitleBar: true });
    pdf.setAuthor("libpdf");
    pdf.setSubject("Model check");
    pdf.setKeywords(["arlington", "check"]);
    pdf.setCreator("arlington-cases");
    pdf.setProducer("libpdf");
    pdf.setCreationDate(new Date("2026-01-02T03:04:05Z"));
    pdf.setModificationDate(new Date("2026-01-02T03:04:05Z"));
    pdf.setTrapped("False");
    pdf.setLanguage("en-CA");
  }),
  created("attachments", pdf => {
    pdf.addPage();
    pdf.addAttachment("note.txt", new TextEncoder().encode("hello"), {
      description: "A note",
      mimeType: "text/plain",
    });
    pdf.addAttachment("data.bin", new Uint8Array([1, 2, 3]));
  }),
  changed(
    "attachment-removed",
    "attachments/attachment.pdf",
    pdf => {
      const [name] = pdf.getAttachments().keys();

      pdf.removeAttachment(name);
    },
    {
      expected: {
        "Target: Entry N": "A link of the fixture goes to the attachment that the case removes.",
      },
    },
  ),
  changed("version-upgraded", ROT0, pdf => {
    pdf.upgradeVersion("1.7");
  }),
];

const annotations: Case[] = [
  created("annotations", pdf => {
    const page = pdf.addPage();
    const rect = { x: 50, y: 700, width: 120, height: 20 };

    page.drawText("Annotated", { x: 50, y: 700, size: 18 });
    page.addHighlightAnnotation({ rect, color: rgb(1, 1, 0), contents: "Highlight" });
    page.addUnderlineAnnotation({ rect: { ...rect, y: 660 } });
    page.addStrikeOutAnnotation({ rect: { ...rect, y: 620 } });
    page.addSquigglyAnnotation({ rect: { ...rect, y: 580 } });
    page.addLinkAnnotation({ rect: { ...rect, y: 540 }, uri: "https://example.com" });
    page.addLinkAnnotation({
      rect: { ...rect, y: 500 },
      destination: { page: pdf.getPage(0)!, type: "Fit" },
    });
    page.addTextAnnotation({
      rect: { x: 300, y: 700, width: 20, height: 20 },
      contents: "A note",
      title: "Reviewer",
      icon: "Comment",
      open: true,
    });
    page.addLineAnnotation({
      start: { x: 300, y: 650 },
      end: { x: 450, y: 600 },
      endStyle: "OpenArrow",
      color: rgb(1, 0, 0),
    });
    page.addSquareAnnotation({
      rect: { x: 300, y: 500, width: 80, height: 60 },
      color: rgb(0, 0, 1),
      fillColor: rgb(0.8, 0.8, 1),
    });
    page.addCircleAnnotation({ rect: { x: 400, y: 500, width: 80, height: 60 } });
    page.addStampAnnotation({ rect: { x: 300, y: 400, width: 150, height: 50 }, name: "Approved" });
    page.addInkAnnotation({
      paths: [
        [
          { x: 50, y: 400 },
          { x: 80, y: 430 },
          { x: 110, y: 400 },
        ],
      ],
    });
  }),
  {
    name: "annotations-flattened",
    make: async () => {
      const pdf = PDF.create();
      const page = pdf.addPage();

      page.addHighlightAnnotation({ rect: { x: 50, y: 700, width: 120, height: 20 } });
      page.addSquareAnnotation({ rect: { x: 300, y: 500, width: 80, height: 60 } });

      const reloaded = await PDF.load(await pdf.save());

      reloaded.flattenAnnotations();

      return reloaded.save();
    },
  },
  {
    name: "annotations-removed",
    make: async () => {
      const pdf = PDF.create();

      pdf.addPage().addHighlightAnnotation({ rect: { x: 50, y: 700, width: 120, height: 20 } });

      const reloaded = await PDF.load(await pdf.save());

      reloaded.getPage(0)!.removeAnnotations();

      return reloaded.save();
    },
  },
];

const pages: Case[] = [
  changed("roundtrip", ROT0, () => {}),
  ...[
    "basic/document.pdf",
    "basic/page_tree_multiple_levels.pdf",
    "basic/rot0-linearized.pdf",
    "basic/sample.pdf",
    "basic/SimpleForm2Fields.pdf",
    "xref/hello3.pdf",
    "xref/length-in-object-stream.pdf",
    "xref/sampleForSpec.pdf",
    "xref/simple-openoffice.pdf",
    "filter/lzw-sample.pdf",
    "attachments/embedded_zip.pdf",
    "layers/pdfjs-49-layers.pdf",
    "forms/fancy_fields.pdf",
    "text/proposal.pdf",
    "scenarios/example-filled-in.pdf",
  ].flatMap(base => {
    const name = base
      .replace(/\.pdf$/, "")
      .replaceAll(/[^A-Za-z0-9]+/g, "-")
      .toLowerCase();

    return [
      changed(`roundtrip-${name}`, base, () => {}),
      changed(
        `roundtrip-${name}-incremental`,
        base,
        pdf => {
          pdf.setTitle("Changed");
        },
        { save: { incremental: true } },
      ),
    ];
  }),
  changed("roundtrip-xref-stream", ROT0, () => {}, { save: { useXRefStream: true } }),
  changed("incremental-no-change", ROT0, () => {}, { save: { incremental: true } }),
  changed(
    "incremental-new-page",
    ROT0,
    pdf => {
      pdf.addPage().drawText("Appended", { x: 50, y: 700 });
    },
    { save: { incremental: true } },
  ),
  changed("pages-added-moved-removed", FORM, pdf => {
    pdf.addPage();
    pdf.movePage(0, 1);
    pdf.removePage(pdf.getPageCount() - 1);
    pdf.getPage(0)!.setRotation(180);
  }),
  {
    name: "merged",
    base: FORM,
    make: async () => (await PDF.merge([await fixture(ROT0), await fixture(FORM)])).save(),
  },
  {
    name: "pages-copied",
    base: FORM,
    make: async () => {
      const pdf = await load(ROT0);

      await pdf.copyPagesFrom(await load(FORM), [0]);

      return pdf.save();
    },
  },
  {
    name: "pages-extracted",
    base: FORM,
    make: async () => (await (await load(FORM)).extractPages([0])).save(),
  },
  {
    name: "page-embedded",
    base: ROT0,
    make: async () => {
      const pdf = PDF.create();
      const embedded = await pdf.embedPage(await load(ROT0), 0);

      pdf.addPage().drawPage(embedded, { x: 50, y: 300, scale: 0.5 });

      return pdf.save();
    },
  },
  changed("layers-flattened", "layers/multiple-layers.pdf", pdf => {
    pdf.flattenLayers();
  }),
  changed("flatten-all", FORM, pdf => {
    pdf.flattenAll();
  }),
];

const forms: Case[] = [
  created("form-created", pdf => {
    const page = pdf.addPage();
    const form = pdf.getOrCreateForm();

    page.drawField(form.createTextField("name", { defaultValue: "Ada", maxLength: 40 }), {
      x: 50,
      y: 700,
      width: 200,
      height: 24,
    });
    page.drawField(form.createTextField("notes", { multiline: true }), {
      x: 50,
      y: 600,
      width: 200,
      height: 80,
    });
    page.drawField(form.createTextField("code", { comb: true, maxLength: 6 }), {
      x: 50,
      y: 560,
      width: 200,
      height: 24,
    });
    page.drawField(form.createCheckbox("agree", { defaultChecked: true }), {
      x: 50,
      y: 520,
      width: 18,
      height: 18,
    });

    const radio = form.createRadioGroup("payment", { options: ["Card", "Bank"] });

    page.drawField(radio, { x: 50, y: 480, width: 18, height: 18, option: "Card" });
    page.drawField(radio, { x: 80, y: 480, width: 18, height: 18, option: "Bank" });
    page.drawField(form.createDropdown("country", { options: ["Canada", "France"] }), {
      x: 50,
      y: 440,
      width: 200,
      height: 24,
    });
    page.drawField(
      form.createListbox("colors", { options: ["Red", "Green", "Blue"], multiSelect: true }),
      { x: 50, y: 340, width: 200, height: 80 },
    );
    form.createSignatureField("signature");
  }),
  created("form-created-with-embedded-font", async pdf => {
    const page = pdf.addPage();
    const font = pdf.embedFont(await fixture("fonts/ttf/DejaVuSans.ttf"));
    const field = pdf.getOrCreateForm().createTextField("name", { font, fontSize: 12 });

    page.drawField(field, { x: 50, y: 700, width: 200, height: 24 });
    field.setValue("Zażółć");
  }),
  ...[false, true].map(incremental =>
    changed(
      `form-filled${incremental ? "-incremental" : ""}`,
      FORM,
      pdf => {
        const form = pdf.getForm()!;

        for (const field of form.getTextFields().slice(0, 3)) {
          field.setValue("Arlington");
        }

        for (const checkbox of form.getCheckboxes()) {
          checkbox.check();
        }

        for (const dropdown of form.getDropdowns()) {
          dropdown.setValue(dropdown.getOptions()[0].value);
        }
      },
      { save: { incremental } },
    ),
  ),
  changed("form-fancy-fields-filled", "forms/fancy_fields.pdf", pdf => {
    const form = pdf.getForm()!;

    for (const field of form.getTextFields()) {
      field.setValue("x");
    }

    form.updateAppearances();
  }),
  changed("form-combed-filled", "forms/with_combed_fields.pdf", pdf => {
    for (const field of pdf.getForm()!.getTextFields()) {
      if (!field.isReadOnly()) {
        field.setValue("1");
      }
    }
  }),
  changed("form-reset", FORM, pdf => {
    pdf.getForm()!.resetAll();
  }),
  changed("form-field-removed", FORM, pdf => {
    const form = pdf.getForm()!;

    form.removeField(form.getFieldNames()[0]);
  }),
  changed("form-flattened", FORM, pdf => {
    pdf.getForm()!.flatten();
  }),
  changed("form-flattened-other", "forms/form_to_flatten.pdf", pdf => {
    pdf.getForm()!.flatten();
  }),
  changed("form-repaired", FORM, pdf => {
    pdf.repairForm();
  }),
];

const security: Case[] = [
  changed(
    "encrypted-aes-256",
    ROT0,
    pdf => {
      pdf.setProtection({ ownerPassword: "owner", permissions: { print: false, copy: false } });
    },
    { expected: AES256, password: "owner" },
  ),
  changed(
    "encrypted-cleartext-metadata",
    ROT0,
    pdf => {
      pdf.setMetadata({ title: "Clear" });
      pdf.setProtection({ ownerPassword: "owner", encryptMetadata: false });
    },
    { expected: AES256, password: "owner" },
  ),
  changed(
    "encrypted-form-xref-stream",
    FORM,
    pdf => {
      pdf.setProtection({ ownerPassword: "owner", userPassword: "" });
    },
    { expected: AES256, password: "owner", save: { useXRefStream: true } },
  ),
  ...["PasswordSample-40bit", "PasswordSample-128bit", "PasswordSample-256bit"].map(
    (name): Case => ({
      name: `protection-removed-${name.toLowerCase()}`,
      base: `encryption/${name}.pdf`,
      basePassword: "owner",
      expected: {
        "arlington: AAnnotFreeText": "An annotation of the fixture, which veraPDF cannot open.",
        "arlington: AEncoding": "A resource dictionary of the fixture, which veraPDF cannot open.",
        "arlington: AResource": "A resource dictionary of the fixture, which veraPDF cannot open.",
      },
      make: async () => {
        const pdf = await PDF.load(await fixture(`encryption/${name}.pdf`), {
          credentials: "owner",
        });

        pdf.removeProtection();

        return pdf.save();
      },
    }),
  ),
];

const NO_REVOCATION = {
  "dss: signature is INDETERMINATE (CERTIFICATE_CHAIN_GENERAL_FAILURE)":
    "This level carries no revocation data, and EU DSS runs with no network access.",
  "dss: timestamp is INDETERMINATE":
    "This level carries no revocation data, and EU DSS runs with no network access.",
};

const B = "PAdES-BASELINE-B";
const T = "PAdES-BASELINE-T";
const LT = "PAdES-BASELINE-LT";
const LTA = "PAdES-BASELINE-LTA";

const signatures: Case[] = [
  {
    name: "signed-b-b",
    base: ROT0,
    expected: PADES,
    make: async () => {
      const { signer, trusted } = await testSigner();
      const { bytes } = await (
        await load(ROT0)
      ).sign({ signer, reason: "Check", location: "Here", contactInfo: "nobody@example.com" });

      return { bytes, signed: { trusted, formats: [B] } };
    },
  },
  {
    name: "signed-pkcs7",
    base: ROT0,
    make: async () => {
      const { signer, trusted } = await testSigner();
      const { bytes } = await (await load(ROT0)).sign({ signer, subFilter: "adbe.pkcs7.detached" });

      return { bytes, signed: { trusted, formats: ["PKCS7-B"] } };
    },
  },
  {
    name: "signed-visible",
    base: ROT0,
    expected: PADES,
    make: async () => {
      const { signer, trusted } = await testSigner();
      const { bytes } = await (
        await load(ROT0)
      ).sign({ signer, appearance: { page: 0, rect: [20, 20, 180, 80] } });

      return { bytes, signed: { trusted, formats: [B] } };
    },
  },
  {
    name: "signed-existing-field",
    base: FORM,
    expected: PADES,
    make: async () => {
      const { signer, trusted } = await testSigner();
      const pdf = await load(FORM);
      const field = pdf.getForm()!.getSignatureFields()[0];
      const { bytes } = await pdf.sign({ signer, fieldName: field?.name });

      return { bytes, signed: { trusted, formats: [B] } };
    },
  },
  {
    name: "signed-twice",
    base: ROT0,
    expected: PADES,
    make: async () => {
      const { signer, trusted } = await testSigner();
      const first = await (await load(ROT0)).sign({ signer, fieldName: "First" });
      const { bytes } = await (await PDF.load(first.bytes)).sign({ signer, fieldName: "Second" });

      return { bytes, signed: { trusted, formats: [B, B] } };
    },
  },
  {
    name: "signed-ml-dsa",
    base: ROT0,
    expected: {
      ...PADES,
      "dss: EU DSS failed": "EU DSS 6.5 on Java 17 cannot read an ML-DSA certificate.",
    },
    make: async () => {
      const { signer, trusted } = await mlDsaSigner();
      const { bytes } = await (await load(ROT0)).sign({ signer });

      return { bytes, signed: { trusted, formats: [B] } };
    },
  },
  {
    name: "signed-b-t",
    base: ROT0,
    expected: { ...PADES, ...NO_REVOCATION },
    make: async () => {
      const { signer, trusted, timestampAuthority } = await testPki();
      const { bytes } = await (await load(ROT0)).sign({ signer, level: "B-T", timestampAuthority });

      return { bytes, signed: { trusted, formats: [T] } };
    },
  },
  {
    name: "signed-b-lt",
    base: ROT0,
    expected: PADES,
    make: async () => {
      const { trusted, ...pki } = await testPki();
      const { bytes } = await (await load(ROT0)).sign({ ...pki, level: "B-LT" });

      return { bytes, signed: { trusted, formats: [LT] } };
    },
  },
  {
    name: "signed-b-lta",
    base: ROT0,
    expected: PADES,
    make: async () => {
      const { trusted, ...pki } = await testPki();
      const { bytes } = await (await load(ROT0)).sign({ ...pki, level: "B-LTA" });

      return { bytes, signed: { trusted, formats: [LTA], timestamps: 1 } };
    },
  },
  {
    name: "signed-then-validation-and-archival-data",
    base: ROT0,
    expected: PADES,
    make: async () => {
      const { trusted, signer, timestampAuthority, revocationProvider } = await testPki();
      const signed = await (await load(ROT0)).sign({ signer, level: "B-T", timestampAuthority });
      const withData = await (
        await PDF.load(signed.bytes)
      ).addValidationData({ revocationProvider });
      const { bytes } = await (
        await PDF.load(withData.bytes)
      ).addArchivalData({ timestampAuthority, revocationProvider });

      return { bytes, signed: { trusted, formats: [LTA], timestamps: 1 } };
    },
  },
  {
    name: "document-timestamp",
    base: ROT0,
    expected: { ...PADES, ...NO_REVOCATION },
    make: async () => {
      const { trusted, timestampAuthority } = await testPki();
      const { bytes } = await (await load(ROT0)).addTimestamp({ timestampAuthority });

      return { bytes, signed: { trusted, formats: [], timestamps: 1 } };
    },
  },
];

export const CASES: Case[] = [
  ...drawing,
  ...fonts,
  ...metadata,
  ...annotations,
  ...pages,
  ...forms,
  ...security,
  ...signatures,
];
