/**
 * Loading a PDF and saving it changes nothing the caller did not ask for.
 *
 * Runs over every fixture. A read call that marks the document as changed, or
 * a save that alters an object nobody touched, fails here.
 */

import { PDF } from "#src/api/pdf";
import { PdfArray } from "#src/objects/pdf-array";
import { PdfDict } from "#src/objects/pdf-dict";
import { PdfNumber } from "#src/objects/pdf-number";
import type { PdfObject } from "#src/objects/pdf-object";
import { PdfRef } from "#src/objects/pdf-ref";
import { PdfStream } from "#src/objects/pdf-stream";
import { PdfString } from "#src/objects/pdf-string";
import { loadFixture, onWorkerd, type FixtureCategory } from "#src/test-utils";
import { describe, expect, it } from "vitest";

const CATEGORIES: FixtureCategory[] = [
  "attachments",
  "basic",
  "encryption",
  "filter",
  "forms",
  "issues",
  "layers",
  "malformed",
  "scenarios",
  "text",
  "xref",
];

// The largest fixtures take a while to read in full
const SLOW_FIXTURE_TIMEOUT = 120_000;

const PASSWORDS = [undefined, "user", "owner", "secret"];

// Stream entries a full save may rewrite: it compresses unfiltered streams
const STREAM_ENCODING_KEYS = new Set(["Length", "Filter", "DecodeParms", "DL"]);

/** Every fixture PDF as [category, path inside the category]. Node only: workerd has no directory listing. */
async function listFixtures(): Promise<[FixtureCategory, string][]> {
  const { readdir } = await import("node:fs/promises");
  const found: [FixtureCategory, string][] = [];

  for (const category of CATEGORIES) {
    const entries = await readdir(`fixtures/${category}`, { recursive: true });

    for (const entry of entries.sort()) {
      if (entry.endsWith(".pdf")) {
        found.push([category, entry]);
      }
    }
  }

  return found;
}

/** Load with the first password that opens the file, or null when none does. */
async function open(bytes: Uint8Array): Promise<{ pdf: PDF; password?: string } | null> {
  for (const password of PASSWORDS) {
    try {
      const pdf = await PDF.load(bytes, password ? { credentials: password } : {});

      if (!pdf.isEncrypted || pdf.isAuthenticated) {
        return { pdf, password };
      }
    } catch {
      // Try the next password
    }
  }

  return null;
}

/** The read calls of the public API, as a caller would make them. */
function readCalls(pdf: PDF): [string, () => unknown][] {
  const calls: [string, () => unknown][] = [
    ["getMetadata", () => pdf.getMetadata()],
    ["getAttachments", () => pdf.getAttachments()],
    ["getLayers", () => pdf.getLayers()],
    ["getPermissions", () => pdf.getPermissions()],
    ["getSecurity", () => pdf.getSecurity()],
    ["canSaveIncrementally", () => pdf.canSaveIncrementally()],
    ["extractText", () => pdf.extractText()],
  ];

  for (const [i, page] of pdf.getPages().slice(0, 3).entries()) {
    calls.push(
      [`page ${i} boxes`, () => [page.getMediaBox(), page.getCropBox(), page.getTrimBox()]],
      [`page ${i} getAnnotations`, () => page.getAnnotations()],
    );
  }

  const form = pdf.getForm();

  for (const field of form?.getFields().slice(0, 30) ?? []) {
    calls.push([`field ${field.name} getValue`, () => field.getValue()]);
  }

  return calls;
}

/** Make each read call; return the first that leaves the document changed. */
async function firstMutatingRead(pdf: PDF): Promise<string | null> {
  for (const [label, call] of readCalls(pdf)) {
    try {
      await call();
    } catch {
      // A read that throws on a broken file is not what this test is about
    }

    if (pdf.hasChanges()) {
      return label;
    }
  }

  return null;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** Walk both object graphs from the trailer and list what the saved one changed. */
function differences(source: PDF, saved: PDF): string[] {
  const found = new Set<string>();
  const visited = new Set<number>();

  const walk = (a: PdfObject | undefined, b: PdfObject | undefined, key: string): void => {
    if (a instanceof PdfRef) {
      if (visited.has(a.objectNumber)) {
        return;
      }

      visited.add(a.objectNumber);
      a = source.getObject(a) ?? undefined;
    }

    if (b instanceof PdfRef) {
      b = saved.getObject(b) ?? undefined;
    }

    // A reference to nothing reads as null, and the save writes it as such
    if (!a || a.type === "null") {
      return;
    }

    if (!b || a.type !== b.type) {
      found.add(`/${key}: ${a.type} became ${b?.type ?? "nothing"}`);

      return;
    }

    if (a instanceof PdfDict && b instanceof PdfDict) {
      const isStream = a instanceof PdfStream;
      const ignored = (name: string) => isStream && STREAM_ENCODING_KEYS.has(name);

      for (const [name] of b) {
        if (!a.has(name) && !ignored(name.value)) {
          found.add(`/${name.value} added`);
        }
      }

      if (a instanceof PdfStream && b instanceof PdfStream) {
        let decoded: [Uint8Array, Uint8Array] | undefined;

        try {
          decoded = [a.getDecodedData(), b.getDecodedData()];
        } catch {
          // A stream that does not decode is compared as stored
        }

        if (!sameBytes(...(decoded ?? [a.data, b.data]))) {
          found.add(`stream data under /${key} differs`);
        }
      }

      for (const [name, value] of a) {
        if (ignored(name.value)) {
          continue;
        }

        if (!b.has(name)) {
          found.add(`/${name.value} dropped`);
        } else if (name.value !== "Parent" && name.value !== "P") {
          walk(value, b.get(name), name.value);
        }
      }

      return;
    }

    if (a instanceof PdfArray && b instanceof PdfArray) {
      if (a.length !== b.length) {
        found.add(`array under /${key} changed length`);

        return;
      }

      for (let i = 0; i < a.length; i++) {
        walk(a.at(i), b.at(i), key);
      }

      return;
    }

    if (a instanceof PdfString && b instanceof PdfString) {
      if (!sameBytes(a.bytes, b.bytes)) {
        found.add(`string under /${key} differs`);
      }

      return;
    }

    if (a.toString() !== b.toString()) {
      found.add(`${a.type} under /${key} differs`);
    }
  };

  walk(source.context.info.trailer.get("Root"), saved.context.info.trailer.get("Root"), "Root");
  walk(source.context.info.trailer.get("Info"), saved.context.info.trailer.get("Info"), "Info");

  if (source.getPageCount() !== saved.getPageCount()) {
    found.add("page count differs");
  }

  return [...found];
}

describe.skipIf(onWorkerd)("load and save change nothing unasked", async () => {
  const fixtures = onWorkerd ? [] : await listFixtures();

  it("finds the fixtures", () => {
    expect(fixtures.length).toBeGreaterThan(80);
  });

  it.each(fixtures)(
    "%s/%s: reading leaves the document unchanged",
    async (category, name) => {
      const bytes = await loadFixture(category, name);
      const opened = await open(bytes);

      if (!opened) {
        return;
      }

      expect(opened.pdf.hasChanges(), "changed by load").toBe(false);
      expect(await firstMutatingRead(opened.pdf), "read call that changed the document").toBeNull();
      expect(await opened.pdf.save({ incremental: true })).toEqual(bytes);
      expect(await opened.pdf.save()).toEqual(bytes);
    },
    SLOW_FIXTURE_TIMEOUT,
  );

  it.each(fixtures)(
    "%s/%s: an incremental save appends only the edited object",
    async (category, name) => {
      const bytes = await loadFixture(category, name);
      const opened = await open(bytes);

      if (!opened || opened.pdf.canSaveIncrementally() !== null) {
        return;
      }

      const { trailer } = opened.pdf.context.info;
      const root = trailer.getRef("Root")?.objectNumber ?? -1;
      // A malformed /Size can sit below the catalog's number
      const size = Math.max(trailer.getNumber("Size")?.value ?? 0, root + 1);

      opened.pdf.getCatalog().set("AuditProbe", PdfNumber.of(1));

      const out = await opened.pdf.save({ incremental: true });
      const appended = new TextDecoder("latin1").decode(out.subarray(bytes.length));
      // New objects (a cross-reference stream) take numbers from /Size up
      const rewritten = [...appended.matchAll(/(?:^|\s)(\d+) \d+ obj\b/g)]
        .map(match => Number(match[1]))
        .filter(objectNumber => objectNumber < size);

      expect(sameBytes(out.subarray(0, bytes.length), bytes), "original bytes kept").toBe(true);
      expect(rewritten).toEqual([root]);
    },
    SLOW_FIXTURE_TIMEOUT,
  );

  it.each(fixtures)(
    "%s/%s: a full save keeps every untouched object",
    async (category, name) => {
      const bytes = await loadFixture(category, name);
      const source = await open(bytes);
      const edited = await open(bytes);

      if (!source || !edited) {
        return;
      }

      // One harmless edit on both sides, so that the save really writes
      source.pdf.getCatalog().set("AuditProbe", PdfNumber.of(1));
      edited.pdf.getCatalog().set("AuditProbe", PdfNumber.of(1));

      const out = await edited.pdf.save();
      const saved = await PDF.load(out, source.password ? { credentials: source.password } : {});

      expect(differences(source.pdf, saved)).toEqual([]);
    },
    SLOW_FIXTURE_TIMEOUT,
  );
});
