import { HEX_TABLE } from "#src/helpers/buffer";
import { CHAR_HASH, DELIMITERS, WHITESPACE } from "#src/helpers/chars";
import type { ByteWriter } from "#src/io/byte-writer";

import type { PdfPrimitive } from "./pdf-primitive";

// Characters that need hex escaping in names (PDF 1.7 spec 7.3.5)
// These are: whitespace, delimiters (), <>, [], {}, /, %, #
// Plus anything outside printable ASCII (33-126)
const NAME_NEEDS_ESCAPE = new Set([...WHITESPACE, ...DELIMITERS, CHAR_HASH]);

const textEncoder = new TextEncoder();
const strictDecoder = new TextDecoder("utf-8", { fatal: true });

/**
 * The bytes of a text name, one character for each byte. Text with a
 * character above U+007F becomes its UTF-8 bytes (PDF/A-2 and later need
 * UTF-8 names).
 */
function textToNameBytes(text: string): string {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) {
      let value = "";

      for (const byte of textEncoder.encode(text)) {
        value += String.fromCharCode(byte);
      }

      return value;
    }
  }

  return text;
}

function nameToText(value: string): string {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) {
      const bytes = new Uint8Array(value.length);

      for (let j = 0; j < value.length; j++) {
        bytes[j] = value.charCodeAt(j);
      }

      try {
        return strictDecoder.decode(bytes);
      } catch {
        return value;
      }
    }
  }

  return value;
}

/**
 * Check whether a name is pure "safe" ASCII — every char is printable ASCII
 * (33–126) and not in the escape set. If so, no escaping is needed.
 */
function isSimpleAsciiName(name: string): boolean {
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);

    if (c < 33 || c > 126 || NAME_NEEDS_ESCAPE.has(c)) {
      return false;
    }
  }

  return true;
}

/**
 * Escape a PDF name value for serialization. Each character is one byte.
 *
 * Uses #XX hex escaping (always two digits) for:
 * - Bytes outside printable ASCII (33-126)
 * - Delimiter characters
 * - The # character itself
 */
function escapeName(name: string): string {
  // Fast path: pure safe ASCII needs no escaping
  if (isSimpleAsciiName(name)) {
    return name;
  }

  let result = "";

  for (let i = 0; i < name.length; i++) {
    const byte = name.charCodeAt(i);

    if (byte < 33 || byte > 126 || NAME_NEEDS_ESCAPE.has(byte)) {
      result += `#${HEX_TABLE[byte]}`;
    } else {
      result += name[i];
    }
  }

  return result;
}

/**
 * PDF name object (interned via WeakRef).
 *
 * In PDF: `/Type`, `/Page`, `/Length`
 *
 * Names are interned using a WeakRef cache: as long as any live object
 * (e.g. a PdfDict key) holds a strong reference to a PdfName, calling
 * `PdfName.of()` with the same string returns the *same instance*.
 * Once all strong references are dropped, the GC may collect the
 * PdfName and a FinalizationRegistry cleans up the cache entry.
 *
 * This avoids the correctness bug of LRU-based caching, where eviction
 * of a still-referenced name would break Map key identity in PdfDict.
 *
 * Common PDF names (Type, Page, etc.) are held as static fields and
 * therefore never collected.
 */
export class PdfName implements PdfPrimitive {
  get type(): "name" {
    return "name";
  }

  /** WeakRef cache for interning. Entries are cleaned up by the FinalizationRegistry. */
  private static cache = new Map<string, WeakRef<PdfName>>();

  /** Cleans up dead WeakRef entries from the cache when a PdfName is GC'd. */
  private static registry = new FinalizationRegistry<string>(name => {
    const ref = PdfName.cache.get(name);

    // Only delete if the entry is actually dead — a new instance for the
    // same name may have been inserted since the old one was collected.
    if (ref && ref.deref() === undefined) {
      PdfName.cache.delete(name);
    }
  });

  /**
   * Pre-cached common names that are always available.
   * These are stored as static readonly fields, so they always have
   * strong references and their WeakRefs never die.
   */
  private static readonly permanentCache = new Map<string, PdfName>();

  // Common PDF names (pre-cached in permanent cache)
  // -- Document structure --
  static readonly Type = PdfName.createPermanent("Type");
  static readonly Subtype = PdfName.createPermanent("Subtype");
  static readonly Page = PdfName.createPermanent("Page");
  static readonly Pages = PdfName.createPermanent("Pages");
  static readonly Catalog = PdfName.createPermanent("Catalog");
  static readonly Count = PdfName.createPermanent("Count");
  static readonly Kids = PdfName.createPermanent("Kids");
  static readonly Parent = PdfName.createPermanent("Parent");
  static readonly MediaBox = PdfName.createPermanent("MediaBox");
  static readonly Resources = PdfName.createPermanent("Resources");
  static readonly Contents = PdfName.createPermanent("Contents");
  static readonly Annots = PdfName.createPermanent("Annots");
  // -- Trailer / xref --
  static readonly Root = PdfName.createPermanent("Root");
  static readonly Size = PdfName.createPermanent("Size");
  static readonly Info = PdfName.createPermanent("Info");
  static readonly Prev = PdfName.createPermanent("Prev");
  static readonly ID = PdfName.createPermanent("ID");
  static readonly Encrypt = PdfName.createPermanent("Encrypt");
  // -- Streams --
  static readonly Length = PdfName.createPermanent("Length");
  static readonly Filter = PdfName.createPermanent("Filter");
  static readonly FlateDecode = PdfName.createPermanent("FlateDecode");
  // -- Fonts / resources --
  static readonly Font = PdfName.createPermanent("Font");
  static readonly BaseFont = PdfName.createPermanent("BaseFont");
  static readonly Encoding = PdfName.createPermanent("Encoding");
  static readonly XObject = PdfName.createPermanent("XObject");
  // -- Name trees --
  static readonly Names = PdfName.createPermanent("Names");

  /** Cached serialized form (e.g. "/Type"). Computed lazily on first toBytes(). */
  private cachedBytes: Uint8Array | null = null;

  private cachedText: string | null = null;

  /** The bytes, one character for each byte: the key the names are interned by. */
  private constructor(private readonly key: string) {}

  /**
   * The bytes of the name, as a file holds them (without the leading `/`
   * and with each `#xx` escape resolved). This is the identity of the name.
   *
   * A copy: a name is shared, so its bytes must not change.
   */
  get bytes(): Uint8Array {
    const bytes = new Uint8Array(this.key.length);

    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = this.key.charCodeAt(i);
    }

    return bytes;
  }

  /**
   * The name as text, for display and for comparison with text.
   *
   * It is the UTF-8 decode of the bytes. A name whose bytes are not valid
   * UTF-8 has no known text; each of its bytes is then one character
   * (codes 0 to 255).
   *
   * `PdfName.of(name.text)` is the same name only when the bytes are UTF-8.
   * To reuse a name, pass the PdfName itself.
   */
  get text(): string {
    this.cachedText ??= nameToText(this.key);

    return this.cachedText;
  }

  /**
   * True when the bytes are UTF-8, so that `PdfName.of(name.text)` is this
   * name. Only such a name can be handed out as text and used again.
   */
  get isText(): boolean {
    return textToNameBytes(this.text) === this.key;
  }

  /** The name as PDF syntax without the leading `/`, each special byte as `#xx`. */
  get escaped(): string {
    return escapeName(this.key);
  }

  /**
   * Get or create an interned PdfName for the given text.
   * The leading `/` should NOT be included.
   *
   * Non-ASCII text becomes its UTF-8 bytes: `PdfName.of("Caf\u00e9")`
   * writes `/Caf#C3#A9`. To use the name of an object read from a file,
   * pass the PdfName itself, not its `text`.
   */
  static of(text: string): PdfName {
    return PdfName.ofBytes(textToNameBytes(text));
  }

  /** Get or create an interned PdfName from its bytes, for a name that is not UTF-8 text. */
  static fromBytes(bytes: Uint8Array): PdfName {
    let key = "";

    for (const byte of bytes) {
      key += String.fromCharCode(byte);
    }

    return PdfName.ofBytes(key);
  }

  /**
   * @internal Get or create an interned PdfName from its bytes held in a
   * string, one character for each byte (codes 0 to 255). For the parser.
   */
  static ofBytes(name: string): PdfName {
    // Check permanent cache first (common names — always alive)
    const permanent = PdfName.permanentCache.get(name);

    if (permanent) {
      return permanent;
    }

    // Check WeakRef cache
    const ref = PdfName.cache.get(name);

    if (ref) {
      const existing = ref.deref();

      if (existing) {
        return existing;
      }
    }

    // Create new instance, store WeakRef, register for cleanup
    const instance = new PdfName(name);

    PdfName.cache.set(name, new WeakRef(instance));
    PdfName.registry.register(instance, name);

    return instance;
  }

  /**
   * Clear the name cache.
   *
   * Useful for long-running applications that process many PDFs
   * and want to reclaim memory between documents.
   *
   * Note: Common names (Type, Page, etc.) are not cleared.
   */
  static clearCache(): void {
    PdfName.cache.clear();
  }

  /**
   * Get the current number of entries in the WeakRef cache.
   * This includes entries whose targets may have been GC'd but whose
   * FinalizationRegistry callbacks haven't run yet.
   */
  static get cacheSize(): number {
    return PdfName.cache.size;
  }

  toBytes(writer: ByteWriter): void {
    let bytes = this.cachedBytes;

    if (bytes === null) {
      bytes = textEncoder.encode(`/${this.escaped}`);

      this.cachedBytes = bytes;
    }

    writer.writeBytes(bytes);
  }

  /**
   * Create a permanent (non-evictable) name.
   * Used for common PDF names that should always be cached.
   */
  private static createPermanent(name: string): PdfName {
    const instance = new PdfName(name);

    PdfName.permanentCache.set(name, instance);

    return instance;
  }
}
