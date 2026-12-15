/**
 * Explicit AcroForm repair for forms whose field tree misses widgets the pages render.
 *
 * Per PDF 32000-1 §12.7.3 a field exists only if /AcroForm /Fields reaches it.
 * Some generators list widgets only in a page's /Annots, and keep a stale
 * off-page copy of one of them in /Fields. Viewers fill such forms anyway,
 * while a spec-faithful tree walk sees almost nothing.
 *
 * Never run implicitly: loading and saving must leave a document as it was.
 */

import type { ObjectRegistry } from "#src/document/object-registry";
import { PdfArray } from "#src/objects/pdf-array";
import { PdfDict } from "#src/objects/pdf-dict";
import { PdfRef } from "#src/objects/pdf-ref";

/**
 * What {@link repairAcroForm} changed. All zero for a conformant form.
 */
export interface FormRepairResult {
  /** Fields added to /AcroForm /Fields because no root or /Kids reached them. */
  attached: number;
  /** Widget annotations given the /P page back-reference they lacked. */
  stamped: number;
  /** /Fields entries removed: off-page duplicates of a rendered field, by name. Never a signed signature field. */
  pruned: number;
}

interface RenderedWidget {
  ref: PdfRef;
  dict: PdfDict;
}

/**
 * Repair the form field tree in place. Idempotent.
 *
 * @param catalog The document catalog
 * @param registry The object registry
 * @param pageRefs Page references in document order
 */
export function repairAcroForm(
  catalog: PdfDict,
  registry: ObjectRegistry,
  pageRefs: PdfRef[],
): FormRepairResult {
  const resolve = registry.resolve.bind(registry);
  const acroForm = catalog.getDict("AcroForm", resolve);

  // Without a form there is no /DR or /DA to give the widgets; inventing one is not a repair.
  if (!acroForm) {
    return { attached: 0, stamped: 0, pruned: 0 };
  }

  const { widgets, stamped } = indexRenderedWidgets(pageRefs, registry);
  const rendered = {
    refs: new Set(widgets.map(w => w.ref)),
    names: new Set(widgets.map(w => qualifiedName(w.dict, registry))),
    pages: new Set(pageRefs),
  };

  let fields = acroForm.getArray("Fields", resolve);
  const pruned = fields ? pruneDuplicateWidgets(fields, rendered, registry) : 0;
  const known = fields ? reachableFromFields(fields, registry) : new Set<PdfRef>();

  let attached = 0;

  for (const widget of widgets) {
    const root = findUnreachedRoot(widget, known, registry);

    if (!root) {
      continue;
    }

    if (!fields) {
      fields = new PdfArray([]);
      acroForm.set("Fields", fields);
    }

    fields.push(root);
    known.add(root);
    attached++;
  }

  return { attached, stamped, pruned };
}

function indexRenderedWidgets(
  pageRefs: PdfRef[],
  registry: ObjectRegistry,
): { widgets: RenderedWidget[]; stamped: number } {
  const resolve = registry.resolve.bind(registry);
  const widgets: RenderedWidget[] = [];
  const seen = new Set<PdfRef>();
  let stamped = 0;

  for (const pageRef of pageRefs) {
    const page = resolve(pageRef);

    if (!(page instanceof PdfDict)) {
      continue;
    }

    const annots = page.getArray("Annots", resolve);

    for (const item of annots ?? []) {
      // A direct annotation dict has no reference /Fields could hold.
      if (!(item instanceof PdfRef) || seen.has(item)) {
        continue;
      }

      const annot = resolve(item);

      if (!(annot instanceof PdfDict) || annot.getName("Subtype", resolve)?.value !== "Widget") {
        continue;
      }

      seen.add(item);

      if (!annot.has("P")) {
        annot.set("P", pageRef);
        stamped++;
      }

      widgets.push({ ref: item, dict: annot });
    }
  }

  return { widgets, stamped };
}

/**
 * Drop /Fields roots that are stale off-page copies of a rendered field: bare
 * widgets no page renders, whose /P names no page, with the fully qualified
 * name of a rendered widget. Any other unrendered field (a hidden data field,
 * a widget a page forgot to list, a signed signature field) holds data and
 * stays.
 */
function pruneDuplicateWidgets(
  fields: PdfArray,
  rendered: { refs: Set<PdfRef>; names: Set<string>; pages: Set<PdfRef> },
  registry: ObjectRegistry,
): number {
  const resolve = registry.resolve.bind(registry);
  let pruned = 0;

  for (let i = fields.length - 1; i >= 0; i--) {
    const item = fields.at(i);

    if (!(item instanceof PdfRef) || rendered.refs.has(item)) {
      continue;
    }

    const dict = resolve(item);

    if (!(dict instanceof PdfDict)) {
      continue;
    }

    const page = dict.getRef("P");

    // A signature is never dropped: it vouches for bytes whatever the form looks like.
    const signed = dict.getName("FT", resolve)?.value === "Sig" && dict.has("V");

    if (
      dict.getName("Subtype", resolve)?.value === "Widget" &&
      !dict.has("Kids") &&
      !signed &&
      !(page && rendered.pages.has(page)) &&
      rendered.names.has(qualifiedName(dict, registry))
    ) {
      fields.remove(i);
      pruned++;
    }
  }

  return pruned;
}

/** The /T of a field and its /Parent chain, joined with dots (§12.7.3.2). */
function qualifiedName(dict: PdfDict, registry: ObjectRegistry): string {
  const parts: string[] = [];
  const seen = new Set<PdfDict>();
  let current: PdfDict | undefined = dict;

  while (current && !seen.has(current)) {
    seen.add(current);

    const name = current.getString("T")?.asString();

    if (name) {
      parts.unshift(name);
    }

    const parent = current.getRef("Parent");
    const resolved: unknown = parent ? registry.resolve(parent) : undefined;

    current = resolved instanceof PdfDict ? resolved : undefined;
  }

  return parts.join(".");
}

function reachableFromFields(fields: PdfArray, registry: ObjectRegistry): Set<PdfRef> {
  const resolve = registry.resolve.bind(registry);
  const known = new Set<PdfRef>();
  const queue = fields.toArray();

  while (queue.length > 0) {
    const item = queue.pop();

    if (!(item instanceof PdfRef) || known.has(item)) {
      continue;
    }

    known.add(item);

    const dict = resolve(item);

    if (dict instanceof PdfDict) {
      queue.push(...(dict.getArray("Kids", resolve) ?? []));
    }
  }

  return known;
}

/**
 * Walk up /Parent to the field that should be a /Fields root. Returns null
 * when /Fields already reaches the widget or any of its ancestors, so a
 * partially listed hierarchy is not attached twice.
 */
function findUnreachedRoot(
  widget: RenderedWidget,
  known: Set<PdfRef>,
  registry: ObjectRegistry,
): PdfRef | null {
  const chain = new Set<PdfRef>([widget.ref]);
  let ref = widget.ref;
  let dict = widget.dict;

  if (known.has(ref)) {
    return null;
  }

  for (;;) {
    const parentRef = dict.getRef("Parent");

    if (!parentRef || chain.has(parentRef)) {
      return ref;
    }

    if (known.has(parentRef)) {
      return null;
    }

    const parent = registry.resolve(parentRef);

    if (!(parent instanceof PdfDict)) {
      return ref;
    }

    chain.add(parentRef);
    ref = parentRef;
    dict = parent;
  }
}
