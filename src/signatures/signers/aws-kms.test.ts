import { PDF } from "#src/api/pdf";
import { DER_TAG_SET } from "#src/signatures/utils";
import { PinnedKeyVerifier } from "#src/signatures/verifiers";
import {
  createTsaChain,
  fakeTimestampAuthority,
  issueCertificate,
  issueMlDsaCertificate,
  type TestCertificate,
} from "#src/test-pki";
import { loadFixture } from "#src/test-utils";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { beforeAll, describe, expect, it } from "vitest";

import { KmsSignerError } from "../types";
import { type AwsKmsClient, AwsKmsSigner } from "./aws-kms";

type SignInput = Parameters<AwsKmsClient["sign"]>[0];

const RSA_ALGORITHMS = [256, 384, 512].flatMap(bits => [
  `RSASSA_PKCS1_V1_5_SHA_${bits}`,
  `RSASSA_PSS_SHA_${bits}`,
]);

// DigestInfo prefix of SHA-256 (RFC 8017, 9.2 note 1)
const SHA256_DIGEST_INFO = "3031300d060960864801650304020105000420";

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const fromBase64Url = (text: string) =>
  BigInt(
    `0x${hex(Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0)))}`,
  );

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;

  for (base %= modulus; exponent > 0n; exponent >>= 1n) {
    if (exponent & 1n) {
      result = (result * base) % modulus;
    }

    base = (base * base) % modulus;
  }

  return result;
}

/**
 * A stand-in for KMS with one RSA key. It signs a SHA-256 digest with PKCS#1
 * v1.5, as KMS does for MessageType DIGEST: WebCrypto cannot sign a digest.
 */
async function fakeKms(keys: CryptoKeyPair, override: Partial<AwsKmsClient> = {}) {
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", keys.privateKey);
  const calls: SignInput[] = [];

  const client: AwsKmsClient = {
    getPublicKey: async () => ({
      PublicKey: spki,
      KeySpec: "RSA_2048",
      KeyUsage: "SIGN_VERIFY",
      SigningAlgorithms: RSA_ALGORITHMS,
    }),
    sign: async input => {
      calls.push(input);

      const padding = "ff".repeat(256 - 3 - SHA256_DIGEST_INFO.length / 2 - input.Message.length);
      const block = BigInt(`0x0001${padding}00${SHA256_DIGEST_INFO}${hex(input.Message)}`);
      const signature = modPow(block, fromBase64Url(jwk.d!), fromBase64Url(jwk.n!));

      return {
        Signature: Uint8Array.from(signature.toString(16).padStart(512, "0").match(/../g)!, b =>
          parseInt(b, 16),
        ),
      };
    },
    ...override,
  };

  return { client, calls };
}

describe("AwsKmsSigner", () => {
  let rsa: TestCertificate;

  beforeAll(async () => {
    const keys = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );

    rsa = await issueCertificate("AWS KMS signer", { keys });
  });

  it("signs a document: KMS gets the digest, and the signature verifies", async () => {
    const { client, calls } = await fakeKms(rsa.keys);
    const signer = await AwsKmsSigner.create({
      client,
      keyId: "alias/seal",
      certificate: rsa.der,
    });
    const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));

    const { bytes } = await pdf.sign({ signer });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      KeyId: "alias/seal",
      MessageType: "DIGEST",
      SigningAlgorithm: "RSASSA_PKCS1_V1_5_SHA_256",
    });
    expect(calls[0].Message).toHaveLength(32);
    expect(await new PinnedKeyVerifier([rsa.der]).verify(bytes)).not.toBeNull();
  });

  it("uses RSA-PSS when asked", async () => {
    const { client, calls } = await fakeKms(rsa.keys);
    const signer = await AwsKmsSigner.create({
      client,
      keyId: "k",
      certificate: rsa.der,
      rsaPadding: "RSA-PSS",
    });

    await signer.sign(new Uint8Array([1]), "SHA-384");

    expect(signer.signatureAlgorithm).toBe("RSA-PSS");
    expect(calls[0].SigningAlgorithm).toBe("RSASSA_PSS_SHA_384");
    expect(calls[0].Message).toHaveLength(48);
  });

  it("takes the one digest of an ECC key from KMS", async () => {
    const ec = await issueCertificate("AWS KMS EC signer");
    const { client, calls } = await fakeKms(rsa.keys, {
      getPublicKey: async () => ({
        PublicKey: new Uint8Array(await crypto.subtle.exportKey("spki", ec.keys.publicKey)),
        KeySpec: "ECC_NIST_P256",
        KeyUsage: "SIGN_VERIFY",
        SigningAlgorithms: ["ECDSA_SHA_256"],
      }),
    });
    const signer = await AwsKmsSigner.create({ client, keyId: "k", certificate: ec.der });

    expect(signer.keyType).toBe("EC");
    expect(signer.signatureAlgorithm).toBe("ECDSA");
    expect(signer.digestAlgorithms).toEqual(["SHA-256"]);
    await expect(signer.sign(new Uint8Array([1]), "SHA-384")).rejects.toThrow(/SHA-256.*SHA-384/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a certificate issued for another key", async () => {
    const other = await issueCertificate("Other key");
    const { client } = await fakeKms(rsa.keys);

    await expect(
      AwsKmsSigner.create({ client, keyId: "k", certificate: other.der }),
    ).rejects.toThrow(/does not match KMS key/);
  });

  it.each([
    [{ KeyUsage: "ENCRYPT_DECRYPT" }, /not SIGN_VERIFY/],
    [{ KeySpec: "ECC_SECG_P256K1" }, /Unsupported KMS key spec.*ECC_SECG_P256K1/],
    [{ KeySpec: "ED25519" }, /Unsupported KMS key spec.*ED25519/],
    [{ SigningAlgorithms: ["RSASSA_PSS_SHA_256"] }, /does not support RSASSA-PKCS1-v1_5/],
  ])("refuses a key that KMS describes as %j", async (described, message) => {
    const base = await fakeKms(rsa.keys);
    const { client } = await fakeKms(rsa.keys, {
      getPublicKey: async () => ({
        ...(await base.client.getPublicKey({ KeyId: "k" })),
        ...described,
      }),
    });

    await expect(AwsKmsSigner.create({ client, keyId: "k", certificate: rsa.der })).rejects.toThrow(
      message,
    );
  });

  it("names the key and keeps the cause when KMS refuses", async () => {
    const denied = Object.assign(new Error("not authorized"), { name: "AccessDeniedException" });
    const { client } = await fakeKms(rsa.keys, {
      getPublicKey: async () => {
        throw denied;
      },
    });

    const error = await AwsKmsSigner.create({
      client,
      keyId: "alias/seal",
      certificate: rsa.der,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(KmsSignerError);
    expect(error).toMatchObject({
      message: expect.stringMatching(/Permission denied for key: alias\/seal/),
      cause: denied,
    });
  });

  describe("with an ML-DSA key", () => {
    /** A stand-in for KMS with one ML-DSA-65 key: it signs the RAW message, as KMS does. */
    async function fakeMlDsaKms(described: object = {}) {
      const key = await issueMlDsaCertificate("AWS KMS ML-DSA signer");
      const calls: SignInput[] = [];
      const client: AwsKmsClient = {
        getPublicKey: async () => ({
          PublicKey: new Uint8Array(key.cert.subjectPublicKeyInfo.toSchema().toBER(false)),
          KeySpec: "ML_DSA_65",
          KeyUsage: "SIGN_VERIFY",
          SigningAlgorithms: ["ML_DSA_SHAKE_256"],
          ...described,
        }),
        sign: async input => {
          calls.push(input);

          return { Signature: ml_dsa65.sign(input.Message, key.secretKey) };
        },
      };

      return { client, calls, key };
    }

    it("signs a document: KMS gets the signed attributes, and the signature verifies", async () => {
      const { client, calls, key } = await fakeMlDsaKms();
      const signer = await AwsKmsSigner.create({ client, keyId: "alias/pq", certificate: key.der });
      const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));

      const { bytes } = await pdf.sign({ signer });

      expect(signer).toMatchObject({ keyType: "ML-DSA", signatureAlgorithm: "ML-DSA-65" });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        KeyId: "alias/pq",
        MessageType: "RAW",
        SigningAlgorithm: "ML_DSA_SHAKE_256",
      });
      // The signed attributes, not a digest
      expect(calls[0].Message[0]).toBe(DER_TAG_SET);

      const verifier = new PinnedKeyVerifier([key.der]);

      expect(await verifier.verify(bytes)).not.toBeNull();

      // One changed byte of the signed document
      const changed = bytes.slice();

      changed[20] ^= 1;
      expect(await verifier.verify(changed)).toBeNull();
      expect(await new PinnedKeyVerifier([rsa.der]).verify(bytes)).toBeNull();
    });

    it("has room for a signature timestamp in the default placeholder", async () => {
      const { client, key } = await fakeMlDsaKms();
      const signer = await AwsKmsSigner.create({ client, keyId: "k", certificate: key.der });
      const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));
      const { tsa } = await createTsaChain();

      const { bytes } = await pdf.sign({
        signer,
        level: "B-T",
        timestampAuthority: fakeTimestampAuthority(tsa),
      });

      expect(await new PinnedKeyVerifier([key.der]).verify(bytes)).not.toBeNull();
    });

    it("takes the digests that RFC 9882 allows for the parameter set, and no weaker one", async () => {
      const { client, calls, key } = await fakeMlDsaKms();
      const signer = await AwsKmsSigner.create({ client, keyId: "k", certificate: key.der });
      const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));

      expect(signer.digestAlgorithms).toEqual(["SHA-384", "SHA-512"]);
      await expect(pdf.sign({ signer, digestAlgorithm: "SHA-256" })).rejects.toThrow(
        /ML-DSA-65 requires SHA-384 or SHA-512: SHA-256 is too weak/,
      );
      expect(calls).toHaveLength(0);

      const { bytes } = await pdf.sign({ signer, digestAlgorithm: "SHA-384" });

      expect(await new PinnedKeyVerifier([key.der]).verify(bytes)).not.toBeNull();
    });

    it("refuses a message over the KMS limit", async () => {
      const { client, calls, key } = await fakeMlDsaKms();
      const signer = await AwsKmsSigner.create({ client, keyId: "k", certificate: key.der });

      await expect(signer.sign(new Uint8Array(4097), "SHA-512")).rejects.toThrow(/4096 bytes/);
      expect(calls).toHaveLength(0);
    });

    it("refuses a key that does not offer ML_DSA_SHAKE_256", async () => {
      const { client, key } = await fakeMlDsaKms({ SigningAlgorithms: [] });

      await expect(
        AwsKmsSigner.create({ client, keyId: "k", certificate: key.der }),
      ).rejects.toThrow(/does not support ML-DSA-65/);
    });
  });
});

// Against AWS KMS itself. Skipped unless TEST_AWS_KMS_<KEY_SPEC>_KEY (a key id) and
// TEST_AWS_KMS_<KEY_SPEC>_CERT (the path of a DER certificate for that key) are set,
// with AWS credentials and AWS_REGION in the environment.
const kmsKey = (spec: string) => ({
  keyId: process.env[`TEST_AWS_KMS_${spec}_KEY`] ?? "",
  certificatePath: process.env[`TEST_AWS_KMS_${spec}_CERT`] ?? "",
});

describe("AwsKmsSigner integration", () => {
  async function signAndVerify(
    spec: string,
    options: { rsaPadding?: "RSA-PSS"; digestAlgorithm?: "SHA-384" | "SHA-512" } = {},
  ) {
    const { readFile } = await import("node:fs/promises");
    const { keyId, certificatePath } = kmsKey(spec);
    const certificate = new Uint8Array(await readFile(certificatePath));
    const signer = await AwsKmsSigner.create({
      keyId,
      region: process.env.AWS_REGION,
      certificate,
      rsaPadding: options.rsaPadding,
    });
    const pdf = await PDF.load(await loadFixture("basic", "rot0.pdf"));

    const { bytes } = await pdf.sign({ signer, digestAlgorithm: options.digestAlgorithm });

    expect(await new PinnedKeyVerifier([certificate]).verify(bytes)).not.toBeNull();

    return signer;
  }

  describe.skipIf(!kmsKey("RSA_2048").keyId)("RSA_2048", () => {
    it("signs a document with PKCS#1 v1.5", async () => {
      const signer = await signAndVerify("RSA_2048");

      expect(signer).toMatchObject({ keyType: "RSA", signatureAlgorithm: "RSASSA-PKCS1-v1_5" });
      expect(signer.digestAlgorithms).toEqual(["SHA-256", "SHA-384", "SHA-512"]);
    });

    it("signs a document with RSA-PSS", async () => {
      await signAndVerify("RSA_2048", { rsaPadding: "RSA-PSS", digestAlgorithm: "SHA-384" });
    });

    it.skipIf(!kmsKey("ECC_NIST_P256").keyId)(
      "refuses the certificate of another key",
      async () => {
        const { readFile } = await import("node:fs/promises");
        const other = new Uint8Array(await readFile(kmsKey("ECC_NIST_P256").certificatePath));

        await expect(
          AwsKmsSigner.create({ keyId: kmsKey("RSA_2048").keyId, certificate: other }),
        ).rejects.toThrow(/does not match KMS key/);
      },
    );
  });

  it.skipIf(!kmsKey("ECC_NIST_P256").keyId)("signs a document with ECC_NIST_P256", async () => {
    const signer = await signAndVerify("ECC_NIST_P256");

    expect(signer).toMatchObject({ keyType: "EC", signatureAlgorithm: "ECDSA" });
    expect(signer.digestAlgorithms).toEqual(["SHA-256"]);
  });

  it.skipIf(!kmsKey("ECC_NIST_P384").keyId)("signs a document with ECC_NIST_P384", async () => {
    const signer = await signAndVerify("ECC_NIST_P384", { digestAlgorithm: "SHA-384" });

    expect(signer.digestAlgorithms).toEqual(["SHA-384"]);
  });

  it.skipIf(!kmsKey("ML_DSA_65").keyId)("signs a document with ML_DSA_65", async () => {
    const signer = await signAndVerify("ML_DSA_65");

    expect(signer).toMatchObject({ keyType: "ML-DSA", signatureAlgorithm: "ML-DSA-65" });
    expect(signer.digestAlgorithms).toEqual(["SHA-384", "SHA-512"]);
  });

  it.skipIf(!kmsKey("RSA_2048").keyId)("names a key that does not exist", async () => {
    const missing = "00000000-0000-0000-0000-000000000000";

    await expect(
      AwsKmsSigner.create({ keyId: missing, certificate: new Uint8Array() }),
    ).rejects.toThrow(`Key not found: ${missing}`);
  });
});
