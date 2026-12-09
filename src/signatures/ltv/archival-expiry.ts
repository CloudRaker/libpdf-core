/**
 * Expiry of the archival document timestamp chain.
 *
 * A PAdES B-LTA document ends with a document timestamp. A validator can check
 * it only while every certificate in its chain is valid, so a new document
 * timestamp must be added before the first of them expires.
 *
 * ETSI EN 319 142-1: PAdES digital signatures (B-LTA)
 */

import { bytesToHex, toArrayBuffer } from "#src/helpers/buffer.ts";
import type { RefResolver } from "#src/helpers/types.ts";
import { PdfDict } from "#src/objects/pdf-dict.ts";
import type { PdfObject } from "#src/objects/pdf-object.ts";
import { PdfStream } from "#src/objects/pdf-stream.ts";
import { PdfString } from "#src/objects/pdf-string.ts";
import { extractTimestampCertificates, stripDerPadding } from "#src/signatures/utils.ts";
import { fromBER } from "asn1js";
import * as pkijs from "pkijs";

/**
 * Get the earliest `notAfter` in the certificate chain of the newest document timestamp.
 *
 * The newest document timestamp is the last `/Type /DocTimeStamp` value in
 * `/AcroForm /Fields` order. Its chain is the certificates in the timestamp
 * token, then their issuers found among those and the catalog `/DSS /Certs`,
 * walked by issuer name up to a self-signed root. When two certificates share
 * an issuer name (a cross-signed root), both count.
 *
 * Read-only: resolves objects but never changes the document.
 *
 * @param catalog - The document catalog
 * @param resolve - Resolver for indirect references
 * @returns The earliest expiry, or null when there is no document timestamp or its token cannot be read
 */
export function getArchivalTimestampExpiry(catalog: PdfDict, resolve: RefResolver): Date | null {
  const token = findNewestDocumentTimestamp(catalog, resolve);

  if (!token) {
    return null;
  }

  let tokenCerts: pkijs.Certificate[];

  try {
    tokenCerts = extractTimestampCertificates(stripDerPadding(token)).map(parseCertificate);
  } catch {
    return null;
  }

  if (tokenCerts.length === 0) {
    return null;
  }

  const pool = [...tokenCerts, ...readDssCertificates(catalog, resolve)];
  const chain = new Map<string, pkijs.Certificate>();
  const queue = [...tokenCerts];

  while (queue.length > 0) {
    const cert = queue.shift();

    if (!cert) {
      break;
    }

    const key = certificateKey(cert);

    if (chain.has(key)) {
      continue;
    }

    chain.set(key, cert);

    if (cert.issuer.isEqual(cert.subject)) {
      continue;
    }

    queue.push(...pool.filter(candidate => candidate.subject.isEqual(cert.issuer)));
  }

  const expiries = [...chain.values()].map(cert => cert.notAfter.value.getTime());

  return new Date(Math.min(...expiries));
}

/**
 * The /Contents bytes of the last /DocTimeStamp value in the field tree.
 */
function findNewestDocumentTimestamp(catalog: PdfDict, resolve: RefResolver): Uint8Array | null {
  const fields = catalog.getDict("AcroForm", resolve)?.getArray("Fields", resolve);

  if (!fields) {
    return null;
  }

  let newest: Uint8Array | null = null;
  const visited = new Set<PdfDict>();

  const visit = (entry: PdfObject | undefined): void => {
    const field = resolveDict(entry, resolve);

    if (!field || visited.has(field)) {
      return;
    }

    visited.add(field);

    const value = field.getDict("V", resolve);

    if (value?.getName("Type", resolve)?.value === "DocTimeStamp") {
      const contents = value.get("Contents", resolve);

      if (contents instanceof PdfString) {
        newest = contents.bytes;
      }
    }

    const kids = field.getArray("Kids", resolve);

    for (let i = 0; i < (kids?.length ?? 0); i++) {
      visit(kids?.at(i));
    }
  };

  for (let i = 0; i < fields.length; i++) {
    visit(fields.at(i));
  }

  return newest;
}

/**
 * Every readable certificate in the catalog /DSS /Certs array.
 */
function readDssCertificates(catalog: PdfDict, resolve: RefResolver): pkijs.Certificate[] {
  const certs = catalog.getDict("DSS", resolve)?.getArray("Certs", resolve);
  const result: pkijs.Certificate[] = [];

  for (let i = 0; i < (certs?.length ?? 0); i++) {
    const stream = certs?.at(i, resolve);

    if (!(stream instanceof PdfStream)) {
      continue;
    }

    try {
      result.push(parseCertificate(stream.getDecodedData()));
    } catch {
      // An unreadable entry cannot extend the chain.
    }
  }

  return result;
}

function resolveDict(entry: PdfObject | undefined, resolve: RefResolver): PdfDict | null {
  const value = entry?.type === "ref" ? resolve(entry) : entry;

  return value instanceof PdfDict ? value : null;
}

function parseCertificate(der: Uint8Array): pkijs.Certificate {
  const asn1 = fromBER(toArrayBuffer(der));

  if (asn1.offset === -1) {
    throw new Error("Failed to parse certificate");
  }

  return new pkijs.Certificate({ schema: asn1.result });
}

function certificateKey(cert: pkijs.Certificate): string {
  return bytesToHex(new Uint8Array(cert.toSchema().toBER(false)));
}
