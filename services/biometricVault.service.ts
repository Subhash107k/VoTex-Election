import crypto from "crypto";
import { Database, User } from "../src/db/dbService.js";
import { getKmsProvider, KeyManagementProvider } from "./kms.service.js";

export type SimilarityMetric = "euclidean_l2" | "cosine";
export type BiometricModality = "face" | "fingerprint";

export interface EncryptedBiometricTemplateEnvelope {
  id: string;
  userId: string;
  modality?: BiometricModality;
  schemaVersion: "v1" | "v2";
  algorithm: "aes-256-gcm";
  keyVersion: string;
  wrappedDek: string;
  iv: string; // 96-bit (12-byte) CSPRNG IV encoded as base64
  authTag: string; // 128-bit (16-byte) GCM tag encoded as base64
  ciphertext: string;
  modelId: string;
  modelVersion: string;
  embeddingDim: number;
  metric: SimilarityMetric;
  enrolledAt: string;
  rotatedAt?: string;
  updatedAt: string;
}

export interface DecryptedBiometricTemplate {
  id: string;
  userId: string;
  modality: BiometricModality;
  vector: number[];
  modelId: string;
  modelVersion: string;
  embeddingDim: number;
  metric: SimilarityMetric;
  enrolledAt: string;
  source: "vault_encrypted" | "legacy_plaintext";
}

export const DEFAULT_LEGACY_MODEL_ID = "face-api-resnet34";
export const DEFAULT_LEGACY_MODEL_VERSION = "face-api-resnet34-v1";

function sanitizeAadField(v: string): string {
  return String(v).replace(/\|/g, "_");
}

function buildEnvelopeAad(params: {
  userId: string;
  templateId: string;
  modality: BiometricModality;
  modelId: string;
  modelVersion: string;
  metric: SimilarityMetric;
  keyVersion: string;
  schemaVersion: "v1" | "v2";
}): Buffer {
  if (params.schemaVersion === "v1") {
    return Buffer.from(
      `${params.userId}|${params.templateId}|${params.modelVersion}|${params.keyVersion}|v1`,
      "utf8",
    );
  }
  return Buffer.from(
    [
      sanitizeAadField(params.userId),
      sanitizeAadField(params.templateId),
      params.modality,
      sanitizeAadField(params.modelId),
      sanitizeAadField(params.modelVersion),
      params.metric,
      sanitizeAadField(params.keyVersion),
      "v2",
    ].join("|"),
    "utf8",
  );
}

function validateVector(vector: number[], expectedDim?: number): number[] {
  if (!Array.isArray(vector) || vector.length < 32 || vector.length > 1024) {
    throw new Error("Biometric template vector has unsupported dimensions.");
  }
  if (expectedDim !== undefined && vector.length !== expectedDim) {
    throw new Error(
      `Biometric template vector length ${vector.length} does not match expected ${expectedDim}.`,
    );
  }
  const normalized = vector.map((v) => Number(v));
  if (!normalized.every((v) => Number.isFinite(v))) {
    throw new Error("Biometric template vector contains non-finite values.");
  }
  return normalized;
}

export function getVaultMode(): "dual" | "strict" {
  const raw = (process.env.BIOMETRIC_VAULT_MODE || "dual").trim().toLowerCase();
  return raw === "strict" ? "strict" : "dual";
}

export class BiometricVaultService {
  static getVaultMode(): "dual" | "strict" {
    return getVaultMode();
  }
  /**
   * Encrypts a biometric template using Envelope Encryption:
   * - Fresh 256-bit CSPRNG DEK per ciphertext (mathematically eliminates AES-GCM nonce/key collision)
   * - Fresh 96-bit CSPRNG IV per ciphertext
   * - AAD binding userId, templateId, modelVersion, keyVersion, schemaVersion
   * - Plaintext DEK and serialized template buffers zero-filled in finally
   */
  static async encryptTemplate(
    params: {
      userId: string;
      templateId?: string;
      modality?: BiometricModality;
      vector: number[];
      modelId?: string;
      modelVersion?: string;
      metric?: SimilarityMetric;
      enrolledAt?: string;
      rotatedAt?: string;
    },
    kms: KeyManagementProvider = getKmsProvider(),
  ): Promise<EncryptedBiometricTemplateEnvelope> {
    const cleanVector = validateVector(params.vector);
    const modality: BiometricModality = params.modality || "face";
    const templateId = params.templateId || `btpl_${crypto.randomUUID()}`;
    const modelId = params.modelId || DEFAULT_LEGACY_MODEL_ID;
    const modelVersion = params.modelVersion || DEFAULT_LEGACY_MODEL_VERSION;
    const metric: SimilarityMetric = params.metric || "euclidean_l2";
    const nowIso = new Date().toISOString();
    const enrolledAt = params.enrolledAt || nowIso;

    const dek = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const payloadBuffer = Buffer.from(
      JSON.stringify({
        modality,
        vector: cleanVector,
        modelId,
        modelVersion,
        embeddingDim: cleanVector.length,
        metric,
        enrolledAt,
      }),
      "utf8",
    );

    try {
      const wrapped = await kms.wrapDek(dek, {
        userId: params.userId,
        templateId,
        modality,
        purpose: "votex-biometric-template",
      });

      const aad = buildEnvelopeAad({
        userId: params.userId,
        templateId,
        modality,
        modelId,
        modelVersion,
        metric,
        keyVersion: wrapped.keyVersion,
        schemaVersion: "v2",
      });

      const cipher = crypto.createCipheriv("aes-256-gcm", dek, iv, {
        authTagLength: 16,
      });
      cipher.setAAD(aad);
      const encrypted = Buffer.concat([
        cipher.update(payloadBuffer),
        cipher.final(),
      ]);
      const authTag = cipher.getAuthTag();

      return {
        id: templateId,
        userId: params.userId,
        modality,
        schemaVersion: "v2",
        algorithm: "aes-256-gcm",
        keyVersion: wrapped.keyVersion,
        wrappedDek: wrapped.wrappedDek,
        iv: iv.toString("base64"),
        authTag: authTag.toString("base64"),
        ciphertext: encrypted.toString("base64"),
        modelId,
        modelVersion,
        embeddingDim: cleanVector.length,
        metric,
        enrolledAt,
        rotatedAt: params.rotatedAt,
        updatedAt: nowIso,
      };
    } finally {
      dek.fill(0);
      payloadBuffer.fill(0);
    }
  }

  /**
   * Decrypts and authenticates an encrypted biometric envelope strictly for expectedUserId
   * and optional expectedModality (never allowing cross-modality face/fingerprint confusion).
   */
  static async decryptTemplate(
    envelope: EncryptedBiometricTemplateEnvelope,
    expectedUserId: string,
    kms: KeyManagementProvider = getKmsProvider(),
    expectedModality?: BiometricModality,
  ): Promise<DecryptedBiometricTemplate> {
    if (
      !envelope ||
      (envelope.schemaVersion !== "v1" && envelope.schemaVersion !== "v2") ||
      envelope.algorithm !== "aes-256-gcm"
    ) {
      throw new Error("Unsupported biometric template envelope format.");
    }
    if (envelope.userId !== expectedUserId) {
      throw new Error("Biometric template owner mismatch.");
    }
    const envelopeModality: BiometricModality = envelope.modality || "face";
    if (expectedModality && envelopeModality !== expectedModality) {
      throw new Error(
        `Biometric modality mismatch: expected=${expectedModality}, envelope=${envelopeModality}.`,
      );
    }

    const unwrapContext: Record<string, string> =
      envelope.schemaVersion === "v2"
        ? {
            userId: expectedUserId,
            templateId: envelope.id,
            modality: envelopeModality,
            purpose: "votex-biometric-template",
          }
        : {
            userId: expectedUserId,
            templateId: envelope.id,
            purpose: "votex-biometric-template",
          };

    const dek = await kms.unwrapDek(
      envelope.wrappedDek,
      envelope.keyVersion,
      unwrapContext,
    );

    let plaintextBuffer: Buffer | null = null;
    try {
      const iv = Buffer.from(envelope.iv, "base64");
      const authTag = Buffer.from(envelope.authTag, "base64");
      const ciphertext = Buffer.from(envelope.ciphertext, "base64");

      if (iv.length !== 12 || authTag.length !== 16) {
        throw new Error("Invalid AES-256-GCM nonce or authentication tag length.");
      }

      const aad = buildEnvelopeAad({
        userId: expectedUserId,
        templateId: envelope.id,
        modality: envelopeModality,
        modelId: envelope.modelId,
        modelVersion: envelope.modelVersion,
        metric: envelope.metric,
        keyVersion: envelope.keyVersion,
        schemaVersion: envelope.schemaVersion,
      });

      const decipher = crypto.createDecipheriv("aes-256-gcm", dek, iv, {
        authTagLength: 16,
      });
      decipher.setAAD(aad);
      decipher.setAuthTag(authTag);

      plaintextBuffer = Buffer.concat([
        decipher.update(ciphertext),
        decipher.final(),
      ]);

      const parsed = JSON.parse(plaintextBuffer.toString("utf8")) as {
        modality?: BiometricModality;
        vector: number[];
        modelId: string;
        modelVersion: string;
        embeddingDim: number;
        metric: SimilarityMetric;
        enrolledAt: string;
      };

      const validVector = validateVector(parsed.vector, envelope.embeddingDim);
      if (
        parsed.modelVersion !== envelope.modelVersion ||
        parsed.modelId !== envelope.modelId ||
        parsed.metric !== envelope.metric
      ) {
        throw new Error(
          "Decrypted template metadata (modelId/modelVersion/metric) does not match envelope header.",
        );
      }
      if (parsed.modality && parsed.modality !== envelopeModality) {
        throw new Error("Decrypted template modality does not match envelope header.");
      }

      return {
        id: envelope.id,
        userId: expectedUserId,
        modality: envelopeModality,
        vector: validVector,
        modelId: parsed.modelId,
        modelVersion: parsed.modelVersion,
        embeddingDim: validVector.length,
        metric: parsed.metric || envelope.metric,
        enrolledAt: parsed.enrolledAt || envelope.enrolledAt,
        source: "vault_encrypted",
      };
    } finally {
      dek.fill(0);
      if (plaintextBuffer) plaintextBuffer.fill(0);
    }
  }

  /**
   * Encrypts and stores the voter's enrolled template in the dedicated biometric_templates store.
   */
  static async storeEnrolledTemplate(
    params: {
      userId: string;
      modality?: BiometricModality;
      vector: number[];
      modelId?: string;
      modelVersion?: string;
      metric?: SimilarityMetric;
    },
    kms: KeyManagementProvider = getKmsProvider(),
  ): Promise<EncryptedBiometricTemplateEnvelope> {
    const modality: BiometricModality = params.modality || "face";
    const existing = await Database.getBiometricTemplateByUserId(
      params.userId,
      modality,
    );
    const envelope = await this.encryptTemplate(
      {
        userId: params.userId,
        templateId: existing?.id,
        modality,
        vector: params.vector,
        modelId: params.modelId,
        modelVersion: params.modelVersion,
        metric: params.metric,
        enrolledAt: existing?.enrolledAt,
      },
      kms,
    );
    await Database.upsertBiometricTemplate(envelope);
    return envelope;
  }

  /**
   * Loads the voter's enrolled template for a specific modality ("face" vs "fingerprint").
   * Never cross-loads face templates as fingerprint templates or vice versa.
   * In strict mode, legacy plaintext arrays are strictly rejected.
   */
  static async loadEnrolledTemplate(
    user: User,
    kms: KeyManagementProvider = getKmsProvider(),
    modality: BiometricModality = "face",
  ): Promise<DecryptedBiometricTemplate | null> {
    const envelope = (await Database.getBiometricTemplateByUserId(
      user.id,
      modality,
    )) as EncryptedBiometricTemplateEnvelope | null;

    if (envelope) {
      return this.decryptTemplate(envelope, user.id, kms, modality);
    }

    if (modality !== "face" || getVaultMode() === "strict") {
      return null;
    }

    // Avoid empty-array truthy bug: pick non-empty legacy array explicitly
    const legacyRaw =
      Array.isArray((user as any).faceEmbedding) && (user as any).faceEmbedding.length > 0
        ? (user as any).faceEmbedding
        : Array.isArray(user.faceTemplate) && user.faceTemplate.length > 0
          ? user.faceTemplate
          : null;
    if (Array.isArray(legacyRaw) && legacyRaw.length === 128) {
      const valid = legacyRaw.map((n) => Number(n));
      if (valid.every((n) => Number.isFinite(n))) {
        return {
          id: `legacy_${user.id}`,
          userId: user.id,
          modality: "face",
          vector: valid,
          modelId: DEFAULT_LEGACY_MODEL_ID,
          modelVersion: DEFAULT_LEGACY_MODEL_VERSION,
          embeddingDim: 128,
          metric: "euclidean_l2",
          enrolledAt: user.createdAt || new Date().toISOString(),
          source: "legacy_plaintext",
        };
      }
    }

    return null;
  }

  /**
   * Re-encrypts a single voter's vault envelope with a fresh DEK + fresh 96-bit IV
   * wrapped under the currently active KMS key version without requiring voter re-enrollment.
   */
  static async rotateTemplateEnvelope(
    userId: string,
    kms: KeyManagementProvider = getKmsProvider(),
  ): Promise<{ rotated: boolean; previousKeyVersion?: string; newKeyVersion?: string }> {
    const envelope = (await Database.getBiometricTemplateByUserId(
      userId,
    )) as EncryptedBiometricTemplateEnvelope | null;
    if (!envelope) return { rotated: false };

    const activeVersion = kms.getActiveKeyVersion();
    if (envelope.keyVersion === activeVersion) {
      return {
        rotated: false,
        previousKeyVersion: envelope.keyVersion,
        newKeyVersion: activeVersion,
      };
    }

    const decrypted = await this.decryptTemplate(envelope, userId, kms);
    const reEncrypted = await this.encryptTemplate(
      {
        userId,
        templateId: envelope.id,
        vector: decrypted.vector,
        modelId: decrypted.modelId,
        modelVersion: decrypted.modelVersion,
        metric: decrypted.metric,
        enrolledAt: decrypted.enrolledAt,
        rotatedAt: new Date().toISOString(),
      },
      kms,
    );
    await Database.upsertBiometricTemplate(reEncrypted);
    return {
      rotated: true,
      previousKeyVersion: envelope.keyVersion,
      newKeyVersion: reEncrypted.keyVersion,
    };
  }

  static async rotateAllTemplates(
    kms: KeyManagementProvider = getKmsProvider(),
  ): Promise<{ total: number; rotated: number; skipped: number; failed: number }> {
    const envelopes = (await Database.getAllBiometricTemplates()) as EncryptedBiometricTemplateEnvelope[];
    let rotated = 0;
    let skipped = 0;
    let failed = 0;

    for (const env of envelopes) {
      try {
        const res = await this.rotateTemplateEnvelope(env.userId, kms);
        if (res.rotated) rotated++;
        else skipped++;
      } catch {
        failed++;
      }
    }

    return { total: envelopes.length, rotated, skipped, failed };
  }
}
