/**
 * A local test PKI: certificates, a timestamp authority and revocation data,
 * all generated in memory so signature tests need no network.
 *
 * Every certificate uses an ECDSA P-256 key. Tokens, OCSP responses and CRLs
 * are real, signed DER structures that pkijs (and other validators) accept.
 */

import { toArrayBuffer } from "#src/helpers/buffer";
import {
  OID_CONTENT_TYPE,
  OID_KP_DOCUMENT_SIGNING,
  OID_MESSAGE_DIGEST,
  OID_ML_DSA_65,
  OID_SHA256,
  OID_SIGNED_DATA,
  OID_SIGNING_CERTIFICATE_V2,
  OID_TST_INFO,
} from "#src/signatures/oids";
import type {
  DigestAlgorithm,
  RevocationProvider,
  TimestampAuthority,
} from "#src/signatures/types";
import { signedAttributesToBeSigned } from "#src/signatures/utils";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import {
  BitString,
  Constructed,
  Enumerated,
  fromBER,
  Integer,
  ObjectIdentifier,
  OctetString,
  Primitive,
  Sequence,
  Utf8String,
} from "asn1js";
import * as pkijs from "pkijs";

const OID_COMMON_NAME = "2.5.4.3";
const OID_KP_TIME_STAMPING = "1.3.6.1.5.5.7.3.8";
const TSA_POLICY = "1.2.3.4.1";

const DAY = 24 * 60 * 60 * 1000;

export interface TestCertificate {
  cert: pkijs.Certificate;
  der: Uint8Array;
  keys: CryptoKeyPair;
}

export interface IssueOptions {
  /** Signs the certificate; self-signed when omitted. */
  issuer?: TestCertificate;
  /** Subject key; a new P-256 pair when omitted (reuse one to cross-sign). */
  keys?: CryptoKeyPair;
  notBefore?: Date | string;
  /** Defaults to ten years from now. */
  notAfter?: Date | string;
  /** Adds basicConstraints cA and the keyCertSign / cRLSign key usages. */
  ca?: boolean;
  /** Adds a critical id-kp-timeStamping extended key usage, as RFC 3161 requires. */
  timeStamping?: boolean;
  /**
   * Adds the digitalSignature and nonRepudiation key usages and the
   * id-kp-documentSigning extended key usage, which strict validators require.
   */
  documentSigning?: boolean;
}

let nextSerial = 1;

export function generateTestKeys(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
}

function commonName(cn: string): pkijs.RelativeDistinguishedNames {
  return new pkijs.RelativeDistinguishedNames({
    typesAndValues: [
      new pkijs.AttributeTypeAndValue({
        type: OID_COMMON_NAME,
        value: new Utf8String({ value: cn }),
      }),
    ],
  });
}

function toDate(value: Date | string): Date {
  return typeof value === "string" ? new Date(value) : value;
}

function keyUsage(bits: number): pkijs.Extension {
  return new pkijs.Extension({
    extnID: "2.5.29.15",
    critical: true,
    extnValue: new BitString({ valueHex: new Uint8Array([bits]).buffer, unusedBits: 1 }).toBER(
      false,
    ),
  });
}

/**
 * Issue a certificate for the common name `subject`.
 */
export async function issueCertificate(
  subject: string,
  options: IssueOptions = {},
): Promise<TestCertificate> {
  const keys = options.keys ?? (await generateTestKeys());
  const cert = new pkijs.Certificate();

  cert.version = 2;
  cert.serialNumber = new Integer({ value: nextSerial++ });
  cert.subject = commonName(subject);
  cert.issuer = options.issuer ? options.issuer.cert.subject : commonName(subject);
  cert.notBefore.value = toDate(options.notBefore ?? "2020-01-01T00:00:00Z");
  cert.notAfter.value = toDate(options.notAfter ?? new Date(Date.now() + 3650 * DAY));
  cert.extensions = [];

  if (options.ca) {
    cert.extensions.push(
      new pkijs.Extension({
        extnID: "2.5.29.19",
        critical: true,
        extnValue: new pkijs.BasicConstraints({ cA: true }).toSchema().toBER(false),
      }),
      // keyCertSign (bit 5) and cRLSign (bit 6).
      keyUsage(0x06),
    );
  }

  if (options.timeStamping) {
    cert.extensions.push(
      // digitalSignature (bit 0).
      keyUsage(0x80),
      new pkijs.Extension({
        extnID: "2.5.29.37",
        critical: true,
        extnValue: new pkijs.ExtKeyUsage({ keyPurposes: [OID_KP_TIME_STAMPING] })
          .toSchema()
          .toBER(false),
      }),
    );
  }

  if (options.documentSigning) {
    cert.extensions.push(
      // digitalSignature (bit 0) and nonRepudiation (bit 1).
      keyUsage(0xc0),
      new pkijs.Extension({
        extnID: "2.5.29.37",
        extnValue: new pkijs.ExtKeyUsage({ keyPurposes: [OID_KP_DOCUMENT_SIGNING] })
          .toSchema()
          .toBER(false),
      }),
    );
  }

  await cert.subjectPublicKeyInfo.importKey(keys.publicKey);
  await cert.sign((options.issuer?.keys ?? keys).privateKey, "SHA-256");

  return { cert, der: new Uint8Array(cert.toSchema().toBER(false)), keys };
}

export interface TsaChain {
  root: TestCertificate;
  ca: TestCertificate;
  tsa: TestCertificate;
}

/**
 * A root, an intermediate CA and a TSA leaf, with optional distinct expiries.
 */
export async function createTsaChain(
  prefix = "Test",
  notAfter: { root?: Date | string; ca?: Date | string; tsa?: Date | string } = {},
): Promise<TsaChain> {
  const root = await issueCertificate(`${prefix} Root`, { ca: true, notAfter: notAfter.root });
  const ca = await issueCertificate(`${prefix} CA`, {
    issuer: root,
    ca: true,
    notAfter: notAfter.ca,
  });
  const tsa = await issueCertificate(`${prefix} TSA`, {
    issuer: ca,
    timeStamping: true,
    notAfter: notAfter.tsa,
  });

  return { root, ca, tsa };
}

function digestOid(algorithm: DigestAlgorithm): string {
  switch (algorithm) {
    case "SHA-256":
      return OID_SHA256;
    case "SHA-384":
      return "2.16.840.1.101.3.4.2.2";
    case "SHA-512":
      return "2.16.840.1.101.3.4.2.3";
  }
}

interface TokenRequest {
  imprint: pkijs.MessageImprint;
  nonce?: Integer;
}

async function signingCertificateV2(cert: TestCertificate): Promise<pkijs.Attribute> {
  const certHash = await crypto.subtle.digest("SHA-256", toArrayBuffer(cert.der));
  const issuerSerial = new pkijs.IssuerSerial({
    issuer: new pkijs.GeneralNames({
      names: [new pkijs.GeneralName({ type: 4, value: cert.cert.issuer })],
    }),
    serialNumber: cert.cert.serialNumber,
  });

  // SigningCertificateV2 { certs SEQUENCE OF ESSCertIDv2 { certHash, issuerSerial } };
  // the SHA-256 hashAlgorithm is the default and is omitted.
  const essCertId = new Sequence({
    value: [new OctetString({ valueHex: certHash }), issuerSerial.toSchema()],
  });

  return new pkijs.Attribute({
    type: OID_SIGNING_CERTIFICATE_V2,
    values: [new Sequence({ value: [new Sequence({ value: [essCertId] })] })],
  });
}

async function createTimestampToken(
  tsa: TestCertificate,
  certificates: TestCertificate[],
  request: TokenRequest,
): Promise<Uint8Array> {
  const tstInfo = new pkijs.TSTInfo({
    version: 1,
    policy: TSA_POLICY,
    messageImprint: request.imprint,
    serialNumber: new Integer({ value: nextSerial++ }),
    genTime: new Date(),
    // A nonce key with no value makes pkijs write an empty INTEGER, which is not DER
    ...(request.nonce ? { nonce: request.nonce } : {}),
  });
  const tstInfoDer = tstInfo.toSchema().toBER(false);
  const messageDigest = await crypto.subtle.digest("SHA-256", tstInfoDer);

  const signedData = new pkijs.SignedData({
    version: 3,
    encapContentInfo: new pkijs.EncapsulatedContentInfo({
      eContentType: OID_TST_INFO,
      eContent: new OctetString({ valueHex: tstInfoDer }),
    }),
    signerInfos: [
      new pkijs.SignerInfo({
        version: 1,
        sid: new pkijs.IssuerAndSerialNumber({
          issuer: tsa.cert.issuer,
          serialNumber: tsa.cert.serialNumber,
        }),
        signedAttrs: new pkijs.SignedAndUnsignedAttributes({
          type: 0,
          attributes: [
            new pkijs.Attribute({
              type: OID_CONTENT_TYPE,
              values: [new ObjectIdentifier({ value: OID_TST_INFO })],
            }),
            new pkijs.Attribute({
              type: OID_MESSAGE_DIGEST,
              values: [new OctetString({ valueHex: messageDigest })],
            }),
            await signingCertificateV2(tsa),
          ],
        }),
      }),
    ],
    certificates: certificates.map(c => c.cert),
  });

  // pkijs splits eContent into a constructed OCTET STRING; TSAs emit DER, and
  // pkijs's own TSTInfo check only reads the primitive form.
  signedData.encapContentInfo.eContent = new OctetString({ valueHex: tstInfoDer });

  await signedData.sign(tsa.keys.privateKey, 0, "SHA-256");

  const contentInfo = new pkijs.ContentInfo({
    contentType: OID_SIGNED_DATA,
    content: signedData.toSchema(true),
  });

  return new Uint8Array(contentInfo.toSchema().toBER(false));
}

/**
 * A TimestampAuthority that signs RFC 3161 tokens with `tsa` and embeds
 * `certificates` (put the TSA certificate first, then its issuers).
 */
export function fakeTimestampAuthority(
  tsa: TestCertificate,
  certificates: TestCertificate[] = [tsa],
): TimestampAuthority {
  return {
    timestamp: (digest, algorithm) =>
      createTimestampToken(tsa, certificates, {
        imprint: new pkijs.MessageImprint({
          hashAlgorithm: new pkijs.AlgorithmIdentifier({ algorithmId: digestOid(algorithm) }),
          hashedMessage: new OctetString({ valueHex: toArrayBuffer(digest) }),
        }),
      }),
  };
}

/**
 * A certificate that carries a new ML-DSA-65 key, with its secret key. The
 * certificate's own signature is not valid: checks that pin the key ignore it.
 */
export async function issueMlDsaCertificate(
  subject: string,
  options: IssueOptions = {},
): Promise<TestCertificate & { secretKey: Uint8Array }> {
  const { secretKey, publicKey } = ml_dsa65.keygen();
  const issued = await issueCertificate(subject, options);

  issued.cert.subjectPublicKeyInfo = new pkijs.PublicKeyInfo({
    algorithm: new pkijs.AlgorithmIdentifier({ algorithmId: OID_ML_DSA_65 }),
    subjectPublicKey: new BitString({ valueHex: toArrayBuffer(publicKey) }),
  });
  issued.cert = pkijs.Certificate.fromBER(issued.cert.toSchema(true).toBER(false));
  issued.der = new Uint8Array(issued.cert.toSchema().toBER(false));

  return { ...issued, secretKey };
}

/**
 * A TimestampAuthority whose tokens are signed with ML-DSA-65, like a
 * post-quantum TSA. Its self-signed certificate carries the ML-DSA key; the
 * certificate's own signature is not valid, which a token check ignores.
 */
export async function fakeMlDsaTimestampAuthority(): Promise<TimestampAuthority> {
  const { secretKey, ...tsa } = await issueMlDsaCertificate("ML-DSA TSA", { timeStamping: true });

  const ecdsaTsa = fakeTimestampAuthority(tsa);

  return {
    async timestamp(digest, algorithm) {
      const contentInfo = pkijs.ContentInfo.fromBER(
        toArrayBuffer(await ecdsaTsa.timestamp(digest, algorithm)),
      );
      const signedData = new pkijs.SignedData({ schema: contentInfo.content });
      const signerInfo = signedData.signerInfos[0];
      // Re-sign the signed attributes, as a DER SET, with the ML-DSA key.
      const toBeSigned = signedAttributesToBeSigned(
        signerInfo.signedAttrs?.encodedValue ?? new Uint8Array(),
      );

      signerInfo.signatureAlgorithm = new pkijs.AlgorithmIdentifier({ algorithmId: OID_ML_DSA_65 });
      signerInfo.signature = new OctetString({
        valueHex: toArrayBuffer(ml_dsa65.sign(toBeSigned, secretKey)),
      });
      contentInfo.content = signedData.toSchema(true);

      return new Uint8Array(contentInfo.toSchema().toBER(false));
    },
  };
}

/**
 * A `fetch` that answers RFC 3161 TimeStampReq POSTs like a TSA server, for
 * `HttpTimestampAuthority`. The nonce of the request is echoed in the token.
 */
export function fakeTsaFetch(
  tsa: TestCertificate,
  certificates: TestCertificate[] = [tsa],
  /** The nonce to put in the token, given the one of the request. Echoed by default. */
  nonceOf: (requested: Integer | undefined) => Integer | undefined = requested => requested,
): typeof globalThis.fetch {
  const handler = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = init?.body;

    if (!(body instanceof Uint8Array)) {
      return new Response("expected a DER TimeStampReq body", { status: 400 });
    }

    const asn1 = fromBER(toArrayBuffer(body));

    if (asn1.offset === -1) {
      return new Response("malformed TimeStampReq", { status: 400 });
    }

    const request = new pkijs.TimeStampReq({ schema: asn1.result });
    const token = await createTimestampToken(tsa, certificates, {
      imprint: request.messageImprint,
      nonce: nonceOf(request.nonce),
    });
    const tokenAsn1 = fromBER(toArrayBuffer(token));

    // TimeStampResp { status PKIStatusInfo { granted }, timeStampToken }
    const response = new Sequence({
      value: [new Sequence({ value: [new Integer({ value: 0 })] }), tokenAsn1.result],
    });

    return new Response(new Uint8Array(response.toBER(false)), {
      status: 200,
      headers: { "Content-Type": "application/timestamp-reply" },
    });
  };

  // Bun types fetch with a preconnect member that HttpTimestampAuthority never calls.
  return Object.assign(handler, { preconnect: () => undefined });
}

function parseCertificate(der: Uint8Array): pkijs.Certificate {
  return new pkijs.Certificate({ schema: fromBER(toArrayBuffer(der)).result });
}

function nameDer(name: pkijs.RelativeDistinguishedNames): Uint8Array {
  return new Uint8Array(name.toSchema().toBER(false));
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/**
 * A signed OCSP response from `issuer` (acting as its own responder) saying
 * `cert` is good.
 */
export async function createOcspResponse(
  cert: Uint8Array,
  issuer: TestCertificate,
): Promise<Uint8Array> {
  const now = new Date();
  const certId = new pkijs.CertID();

  await certId.createForCertificate(parseCertificate(cert), {
    hashAlgorithm: "SHA-1",
    issuerCertificate: issuer.cert,
  });

  const basic = new pkijs.BasicOCSPResponse({
    tbsResponseData: new pkijs.ResponseData({
      responderID: issuer.cert.subject,
      producedAt: now,
      responses: [
        new pkijs.SingleResponse({
          certID: certId,
          // CertStatus good: [0] IMPLICIT NULL.
          certStatus: new Primitive({ idBlock: { tagClass: 3, tagNumber: 0 } }),
          thisUpdate: now,
          nextUpdate: new Date(now.getTime() + 7 * DAY),
        }),
      ],
    }),
    certs: [issuer.cert],
  });

  await basic.sign(issuer.keys.privateKey, "SHA-256");

  const response = new pkijs.OCSPResponse({
    responseStatus: new Enumerated({ value: 0 }),
    responseBytes: new pkijs.ResponseBytes({
      responseType: pkijs.id_PKIX_OCSP_Basic,
      response: new OctetString({ valueHex: basic.toSchema().toBER(false) }),
    }),
  });

  return new Uint8Array(response.toSchema().toBER(false));
}

/**
 * An empty CRL (nothing revoked) signed by `issuer`.
 */
export async function createCrl(issuer: TestCertificate): Promise<Uint8Array> {
  const now = new Date();
  const crl = new pkijs.CertificateRevocationList({
    version: 1,
    issuer: issuer.cert.subject,
    thisUpdate: new pkijs.Time({ type: 0, value: now }),
    nextUpdate: new pkijs.Time({ type: 0, value: new Date(now.getTime() + 7 * DAY) }),
  });

  await crl.sign(issuer.keys.privateKey, "SHA-256");

  return new Uint8Array(crl.toSchema(true).toBER(false));
}

export interface FakeRevocationProvider extends RevocationProvider {
  /** Certificates OCSP was requested for, in order. */
  ocspRequests: Uint8Array[];
  /** Certificates a CRL was requested for, in order. */
  crlRequests: Uint8Array[];
}

/**
 * A RevocationProvider that answers for certificates issued by one of
 * `authorities`: OCSP responses when the issuer is given, CRLs otherwise.
 * Certificates from any other issuer get null, like a certificate without
 * revocation endpoints.
 */
export function fakeRevocationProvider(authorities: TestCertificate[]): FakeRevocationProvider {
  const ocspRequests: Uint8Array[] = [];
  const crlRequests: Uint8Array[] = [];

  return {
    ocspRequests,
    crlRequests,

    async getOCSP(cert, issuer) {
      ocspRequests.push(cert);

      const authority = authorities.find(a => bytesEqual(a.der, issuer));

      return authority ? createOcspResponse(cert, authority) : null;
    },

    async getCRL(cert) {
      crlRequests.push(cert);

      const issuerName = nameDer(parseCertificate(cert).issuer);
      const authority = authorities.find(a => bytesEqual(nameDer(a.cert.subject), issuerName));

      return authority ? createCrl(authority) : null;
    },
  };
}

/** Serial number and status of the first answer in a DER OCSP response. */
export function readOcspStatus(response: Uint8Array): {
  serialNumber: string;
  status: "good" | "revoked" | "unknown";
} {
  const ocsp = new pkijs.OCSPResponse({ schema: fromBER(toArrayBuffer(response)).result });

  if (!ocsp.responseBytes) {
    throw new Error("OCSP response has no responseBytes");
  }

  const basic = new pkijs.BasicOCSPResponse({
    schema: fromBER(ocsp.responseBytes.response.valueBlock.valueHexView).result,
  });
  const single = basic.tbsResponseData.responses[0];
  const certStatus: unknown = single.certStatus;
  const tag =
    certStatus instanceof Primitive || certStatus instanceof Constructed
      ? certStatus.idBlock.tagNumber
      : -1;

  return {
    serialNumber: serialHex(single.certID.serialNumber),
    status: tag === 0 ? "good" : tag === 1 ? "revoked" : "unknown",
  };
}

export function serialHex(serial: Integer): string {
  return Array.from(serial.valueBlock.valueHexView, b => b.toString(16).padStart(2, "0")).join("");
}
