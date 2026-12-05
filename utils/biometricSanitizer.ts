import crypto from "crypto";

const SENSITIVE_BIOMETRIC_AND_AUTH_KEYS = new Set([
  "passwordHash",
  "faceTemplate",
  "faceEmbedding",
  "encryptedFaceTemplate",
  "fingerprintHash",
  "unsubscribeToken",
]);

/**
 * Strips raw biometric vectors, encrypted template envelopes, and auth secrets
 * from user, profile, or verification payloads before sending API responses.
 */
export function stripBiometricSecrets<T>(obj: T): T {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) {
    return obj.map((item) => stripBiometricSecrets(item)) as unknown as T;
  }
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    if (SENSITIVE_BIOMETRIC_AND_AUTH_KEYS.has(key)) continue;
    copy[key] = value;
  }
  return copy as T;
}

/**
 * Produces a privacy-safe summary of a face verification session/history record.
 * Never exposes raw embeddings, captured images, or image hashes.
 */
export function sanitizeFaceSessionRecord(record: any, options?: { includeFaceImage?: boolean }) {
  if (!record || typeof record !== "object") return null;
  const sanitized: Record<string, unknown> = {
    id: record.id,
    electionId: record.electionId ?? null,
    verificationStatus: record.verificationStatus,
    verificationResult: record.verificationResult ?? null,
    verificationMethod: record.verificationMethod ?? null,
    verificationTimestamp: record.verificationTimestamp || record.verificationTime || record.createdAt || null,
    verifiedAt: record.verifiedAt ?? null,
    expiresAt: record.expiresAt ?? null,
    consumedAt: record.consumedAt ?? null,
    createdAt: record.createdAt ?? null,
    similarityScore: typeof record.similarityScore === "number" ? record.similarityScore : undefined,
    threshold: typeof record.threshold === "number" ? record.threshold : undefined,
    padDecision: record.padDecision ?? undefined,
    challengeStatus: record.challengeStatus ?? undefined,
    modelVersion: record.modelVersion ?? undefined,
  };
  if (options?.includeFaceImage && record.faceImage) {
    sanitized.faceImage = record.faceImage;
  }
  return sanitized;
}

function resolveVoteHmacSecret(): string {
  const configured = process.env.VOTE_HMAC_SECRET?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") {
    throw new Error("VOTE_HMAC_SECRET must be configured in production.");
  }
  return "dev-only-vote-hmac-secret-change-before-production";
}

export function computeVoterCommitmentHash(userId: string, electionId: string): string {
  return crypto
    .createHmac("sha256", resolveVoteHmacSecret())
    .update(`${userId}:${electionId}`)
    .digest("hex");
}

export function computeLegacyVoterCommitmentHash(userId: string, electionId: string): string {
  return crypto
    .createHash("sha256")
    .update(`${userId}_${electionId}`)
    .digest("hex");
}

export function hasUserVotedInAnyElection(
  userId: string,
  elections: Array<{ id: string }>,
  votes: Array<{ electionId?: string; anonymousVoterHash?: string }>,
  participations: Array<{ electionId?: string; voterCommitmentHash?: string }> = [],
): boolean {
  for (const e of elections) {
    const keyedHash = computeVoterCommitmentHash(userId, e.id);
    const legacyHash = computeLegacyVoterCommitmentHash(userId, e.id);
    if (
      participations.some(
        (p) =>
          (!p.electionId || p.electionId === e.id) &&
          (p.voterCommitmentHash === keyedHash ||
            p.voterCommitmentHash === legacyHash),
      )
    ) {
      return true;
    }
    if (
      votes.some(
        (v) =>
          (!v.electionId || v.electionId === e.id) &&
          (v.anonymousVoterHash === keyedHash || v.anonymousVoterHash === legacyHash),
      )
    ) {
      return true;
    }
  }
  return false;
}
