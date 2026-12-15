import { PDF } from "#src/api/pdf";
import { PinnedKeyVerifier } from "#src/signatures/verifiers";
import { issueCertificate, type TestCertificate } from "#src/test-pki";
import { loadFixture } from "#src/test-utils";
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
    [{ KeySpec: "ML_DSA_65" }, /Unsupported KMS key spec.*ML_DSA_65/],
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
});
