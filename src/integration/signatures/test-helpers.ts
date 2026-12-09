/**
 * Shared helpers for signature integration tests.
 */

import { PDF } from "#src/api/pdf";
import { hexToBytes, toArrayBuffer } from "#src/helpers/buffer";
import { PdfRef } from "#src/objects/pdf-ref";
import { PdfStream } from "#src/objects/pdf-stream";
import { CryptoKeySigner, P12Signer } from "#src/signatures/signers";
import { HttpTimestampAuthority } from "#src/signatures/timestamp";
import { extractTimestampFromCms } from "#src/signatures/utils";
import {
  createTsaChain,
  fakeRevocationProvider,
  fakeTsaFetch,
  issueCertificate,
  type FakeRevocationProvider,
  type TestCertificate,
} from "#src/test-pki";
import { loadFixture } from "#src/test-utils";
import { fromBER } from "asn1js";
import * as pkijs from "pkijs";

/** Test P12 files with different encryption formats */
export const P12_FILES = {
  /** AES-256-CBC (modern default) */
  aes256: "test-signer-aes256.p12",
  /** AES-128-CBC */
  aes128: "test-signer-aes128.p12",
  /** Triple DES (legacy but common) */
  tripleDes: "test-signer-3des.p12",
  /** RC2-40 (very old legacy format) */
  legacy: "test-signer-rc2-40.p12",
  /** ECDSA P-256 */
  ecdsaP256: "test-signer-ec-p256-aes256.p12",
  /** ECDSA P-384 */
  ecdsaP384: "test-signer-ec-p384-aes256.p12",
};

/**
 * Load a test P12 signer (default AES-256).
 */
export async function loadTestSigner(filename: string = P12_FILES.aes256): Promise<P12Signer> {
  const p12Bytes = await loadFixture("certificates", filename);

  return P12Signer.create(p12Bytes, "test123");
}

export interface IntegrationPki {
  root: TestCertificate;
  ca: TestCertificate;
  tsa: TestCertificate;
  /** End-entity signing certificate issued by `ca`. */
  signerCert: TestCertificate;
  /** Signs with `signerCert` and embeds the [ca, root] chain. */
  signer: CryptoKeySigner;
  /** An HttpTimestampAuthority whose requests a local fake TSA answers. */
  timestampAuthority: HttpTimestampAuthority;
  /** Signed OCSP responses and CRLs for every certificate of this PKI. */
  revocationProvider: FakeRevocationProvider;
}

/**
 * A local PKI for signing, timestamping and revocation, with no network.
 */
export async function createIntegrationPki(): Promise<IntegrationPki> {
  const { root, ca, tsa } = await createTsaChain("Integration");
  const signerCert = await issueCertificate("Integration Signer", { issuer: ca });

  return {
    root,
    ca,
    tsa,
    signerCert,
    signer: new CryptoKeySigner(signerCert.keys.privateKey, signerCert.der, "EC", "ECDSA", [
      ca.der,
      root.der,
    ]),
    timestampAuthority: new HttpTimestampAuthority("http://tsa.test/", {
      fetch: fakeTsaFetch(tsa, [tsa, ca, root]),
    }),
    revocationProvider: fakeRevocationProvider([root, ca]),
  };
}

export interface DssContents {
  certs: Uint8Array[];
  ocsps: Uint8Array[];
  crls: Uint8Array[];
  vriKeys: string[];
}

/**
 * Read the decoded /Certs, /OCSPs and /CRLs streams and the /VRI keys of the
 * catalog /DSS, or null when there is no DSS.
 */
export async function readDss(bytes: Uint8Array): Promise<DssContents | null> {
  const pdf = await PDF.load(bytes);
  const resolve = pdf.context.registry.resolve.bind(pdf.context.registry);
  const dss = pdf.getCatalog().getDict("DSS", resolve);

  if (!dss) {
    return null;
  }

  const streams = (key: string): Uint8Array[] =>
    (dss.getArray(key, resolve)?.toArray() ?? []).map(item => {
      const stream = item instanceof PdfRef ? resolve(item) : item;

      if (!(stream instanceof PdfStream)) {
        throw new Error(`DSS /${key} entry is not a stream`);
      }

      return stream.getDecodedData();
    });

  return {
    certs: streams("Certs"),
    ocsps: streams("OCSPs"),
    crls: streams("CRLs"),
    vriKeys: [...(dss.getDict("VRI", resolve)?.keys() ?? [])].map(key => key.value),
  };
}

function parseSignedData(der: Uint8Array): pkijs.SignedData {
  const contentInfo = new pkijs.ContentInfo({ schema: fromBER(toArrayBuffer(der)).result });

  return new pkijs.SignedData({ schema: contentInfo.content });
}

/**
 * The TSTInfo of the timestamp in the first signature's CMS, and the SHA-256
 * of that signature's value, which the TSTInfo imprint must equal.
 */
export async function readSignatureTimestamp(
  signed: Uint8Array,
): Promise<{ tstInfo: pkijs.TSTInfo; signatureValueHash: Uint8Array }> {
  const contentsHex = new TextDecoder().decode(signed).match(/\/Contents\s*<([0-9A-Fa-f]+)>/)?.[1];

  if (!contentsHex) {
    throw new Error("No signature /Contents found");
  }

  const cms = hexToBytes(contentsHex);
  const token = extractTimestampFromCms(cms);

  if (!token) {
    throw new Error("Signature has no timestamp token");
  }

  const eContent = parseSignedData(token).encapContentInfo.eContent;

  if (!eContent) {
    throw new Error("Timestamp token has no TSTInfo");
  }

  const signatureValue = parseSignedData(cms).signerInfos[0].signature.valueBlock.valueHexView;

  return {
    tstInfo: new pkijs.TSTInfo({ schema: fromBER(eContent.getValue()).result }),
    signatureValueHash: new Uint8Array(
      await crypto.subtle.digest("SHA-256", toArrayBuffer(signatureValue)),
    ),
  };
}
