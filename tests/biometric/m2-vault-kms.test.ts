import { describe, it, expect, afterEach } from "vitest";
import { Database, User } from "../../src/db/dbService.js";
import { LocalEnvKmsProvider, setKmsProvider } from "../../services/kms.service.js";
import { BiometricVaultService } from "../../services/biometricVault.service.js";

/**
 * Milestone M2 Synthetic Cryptographic Verification Suite
 * Verifies AES-256-GCM envelope encryption, unique per-record DEK + 96-bit IV,
 * AAD cross-user & cross-modelVersion tamper rejection, zero-downtime key rotation,
 * dual-vs-strict vault cutover, and production KMS guard.
 */
describe("M2 — Biometric Vault Envelope AES-256-GCM, KMS & Key Rotation", () => {
  const sampleVector = Array.from({ length: 128 }, (_, i) =>
    Number((Math.sin(i + 1) * 0.18).toFixed(6)),
  );

  const keyV1 = "v1-test-kms-master-secret-key-minimum-32-chars-0001";
  const keyV2 = "v2-test-kms-master-secret-key-minimum-32-chars-0002";

  afterEach(() => {
    setKmsProvider(null);
    delete process.env.BIOMETRIC_VAULT_MODE;
  });

  it("uses a unique 256-bit DEK and unique 96-bit IV on every encryption of the same vector", async () => {
    const kms = new LocalEnvKmsProvider({
      activeKeyVersion: "kek-v1",
      keyring: { "kek-v1": keyV1 },
    });

    const e1 = await BiometricVaultService.encryptTemplate(
      { userId: "usr_vault_1", vector: sampleVector },
      kms,
    );
    const e2 = await BiometricVaultService.encryptTemplate(
      { userId: "usr_vault_1", vector: sampleVector },
      kms,
    );

    expect(e1.iv).not.toBe(e2.iv);
    expect(Buffer.from(e1.iv, "base64").length).toBe(12);
    expect(Buffer.from(e1.authTag, "base64").length).toBe(16);
    expect(e1.wrappedDek).not.toBe(e2.wrappedDek);
    expect(e1.ciphertext).not.toBe(e2.ciphertext);

    const decrypted = await BiometricVaultService.decryptTemplate(
      e1,
      "usr_vault_1",
      kms,
    );
    expect(decrypted.vector).toEqual(sampleVector);
    expect(decrypted.source).toBe("vault_encrypted");
  });

  it("rejects cross-user swap, modelVersion tamper, and ciphertext/authTag tampering via GCM AAD", async () => {
    const kms = new LocalEnvKmsProvider({
      activeKeyVersion: "kek-v1",
      keyring: { "kek-v1": keyV1 },
    });

    const envelope = await BiometricVaultService.encryptTemplate(
      {
        userId: "usr_victim",
        vector: sampleVector,
        modelVersion: "face-api-resnet34-v1",
      },
      kms,
    );

    // 1. Direct owner mismatch
    await expect(
      BiometricVaultService.decryptTemplate(envelope, "usr_attacker", kms),
    ).rejects.toThrow(/owner mismatch/i);

    // 2. Database attacker rewrites envelope.userId to attacker's ID -> KMS context + GCM AAD fail
    const swappedOwner = { ...envelope, userId: "usr_attacker" };
    await expect(
      BiometricVaultService.decryptTemplate(swappedOwner, "usr_attacker", kms),
    ).rejects.toThrow();

    // 3. Attacker tampers with modelVersion in envelope header -> GCM AAD fails
    const tamperedModel = { ...envelope, modelVersion: "sface-v2" };
    await expect(
      BiometricVaultService.decryptTemplate(tamperedModel, "usr_victim", kms),
    ).rejects.toThrow();

    // 4. Bit-flip in ciphertext -> GCM authentication tag fails
    const rawCipher = Buffer.from(envelope.ciphertext, "base64");
    rawCipher[0] ^= 0xff;
    const tamperedCipher = {
      ...envelope,
      ciphertext: rawCipher.toString("base64"),
    };
    await expect(
      BiometricVaultService.decryptTemplate(tamperedCipher, "usr_victim", kms),
    ).rejects.toThrow();
  });

  it("rotates envelopes from kek-v1 to kek-v2 without re-enrollment and retires old key cleanly", async () => {
    const kmsV1 = new LocalEnvKmsProvider({
      activeKeyVersion: "kek-v1",
      keyring: { "kek-v1": keyV1 },
    });

    const userId = "usr_vault_rotate";
    const original = await BiometricVaultService.storeEnrolledTemplate(
      { userId, vector: sampleVector },
      kmsV1,
    );
    expect(original.keyVersion).toBe("kek-v1");

    // Introduce kek-v2 as active writer while keeping kek-v1 readable for rotation
    const kmsDual = new LocalEnvKmsProvider({
      activeKeyVersion: "kek-v2",
      keyring: { "kek-v1": keyV1, "kek-v2": keyV2 },
    });

    const rotation = await BiometricVaultService.rotateTemplateEnvelope(
      userId,
      kmsDual,
    );
    expect(rotation.rotated).toBe(true);
    expect(rotation.previousKeyVersion).toBe("kek-v1");
    expect(rotation.newKeyVersion).toBe("kek-v2");

    const updatedEnv = await Database.getBiometricTemplateByUserId(userId);
    expect(updatedEnv.keyVersion).toBe("kek-v2");
    expect(updatedEnv.iv).not.toBe(original.iv);
    expect(updatedEnv.wrappedDek).not.toBe(original.wrappedDek);

    // Retire kek-v1 completely; rotated envelope still decrypts cleanly with kek-v2 only
    const kmsV2Only = new LocalEnvKmsProvider({
      activeKeyVersion: "kek-v2",
      keyring: { "kek-v2": keyV2 },
    });
    const decrypted = await BiometricVaultService.decryptTemplate(
      updatedEnv,
      userId,
      kmsV2Only,
    );
    expect(decrypted.vector).toEqual(sampleVector);
  });

  it("supports dual migration fallback and blocks legacy plaintext templates in strict mode", async () => {
    const legacyUser: User = {
      id: "usr_legacy_only",
      fullName: "Legacy Voter",
      username: "legacyvoter",
      nationalID: "LEG001",
      email: "legacy@test.votex.gov",
      mobile: "+9779804444444",
      passwordHash: "hash",
      role: "Voter",
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      faceTemplate: sampleVector,
      createdAt: new Date().toISOString(),
    };

    process.env.BIOMETRIC_VAULT_MODE = "dual";
    const dualLoaded = await BiometricVaultService.loadEnrolledTemplate(legacyUser);
    expect(dualLoaded?.source).toBe("legacy_plaintext");
    expect(dualLoaded?.vector).toEqual(sampleVector);

    process.env.BIOMETRIC_VAULT_MODE = "strict";
    const strictLoaded = await BiometricVaultService.loadEnrolledTemplate(legacyUser);
    expect(strictLoaded).toBeNull();
  });

  it("refuses LocalEnvKmsProvider in NODE_ENV=production unless explicitly overridden", () => {
    const prevEnv = process.env.NODE_ENV;
    const prevAllow = process.env.ALLOW_LOCAL_KMS_IN_PROD;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.ALLOW_LOCAL_KMS_IN_PROD;
      expect(() => new LocalEnvKmsProvider()).toThrow(/disabled in production/i);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevAllow !== undefined) process.env.ALLOW_LOCAL_KMS_IN_PROD = prevAllow;
    }
  });
});
