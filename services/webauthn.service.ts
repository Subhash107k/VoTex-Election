/**
 * VoTex Server-Authoritative W3C WebAuthn / FIDO2 Platform Biometric Service (Stage E)
 *
 * Security & Privacy Properties:
 *  - Built strictly on Node.js built-in `crypto` (ECDSA P-256 / Ed25519 / RS256 SPKI
 *    verification + SHA-256 + CSPRNG 256-bit challenges — ZERO custom cryptography).
 *  - NEVER extracts, requests, or stores raw fingerprint images or fingerprint templates.
 *  - Stores ONLY public-key credentials + monotonic `signCount` (clone detection).
 *  - Honestly reports `modalityClaim: "PLATFORM_BIOMETRIC_AUTHENTICATION"` (never
 *    falsely claiming FINGERPRINT_ONLY when OS authenticators support PIN/Face/Touch).
 *  - Binds every authentication challenge and single-use assertion strictly to
 *    `(userId, electionId)` with atomic consumption at voting time.
 */

import crypto from "crypto";
import { Database, type User } from "../src/db/dbService.js";
import { hasUserVotedInAnyElection } from "../utils/biometricSanitizer.js";

export interface WebAuthnCredentialRecord {
  id: string;
  userId: string;
  credentialId: string; // base64url credential ID
  publicKeySpkiB64: string; // base64 DER SubjectPublicKeyInfo
  algorithm: -7 | -257 | -8; // ES256 (-7), RS256 (-257), EdDSA (-8)
  counter: number;
  transports: string[];
  authenticatorAttachment: "platform";
  modalityClaim: "PLATFORM_BIOMETRIC_AUTHENTICATION";
  deviceLabel: string;
  status: "active" | "revoked";
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface WebAuthnChallengeRecord {
  id: string;
  userId: string;
  electionId: string | null;
  purpose: "register" | "authenticate";
  challenge: string; // base64url 256-bit CSPRNG
  rpId: string;
  expectedOrigin: string;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: string;
}

export interface WebAuthnVerifiedAssertion {
  id: string;
  userId: string;
  electionId: string;
  credentialId: string;
  modalityClaim: "PLATFORM_BIOMETRIC_AUTHENTICATION";
  userVerified: boolean;
  verifiedAt: string;
  expiresAt: Date;
  consumedAt: string | null;
}

const CHALLENGE_TTL_MS = 2 * 60 * 1000; // 2 minutes
const ASSERTION_TTL_MS = 5 * 60 * 1000; // 5 minutes
const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;

function toBase64Url(buf: Buffer): string {
  return buf.toString("base64url");
}

function fromBase64Url(str: string): Buffer {
  return Buffer.from(str, "base64url");
}

export function resolveWebAuthnRpAndOrigin(originHeader?: string): {
  rpId: string;
  expectedOrigin: string;
} {
  const configuredOrigin =
    process.env.WEBAUTHN_ORIGIN?.trim() ||
    process.env.FRONTEND_URL?.trim() ||
    process.env.APP_URL?.trim() ||
    originHeader?.trim() ||
    "http://localhost:3000";

  let parsed: URL;
  try {
    parsed = new URL(configuredOrigin);
  } catch {
    parsed = new URL("http://localhost:3000");
  }

  const rpId = process.env.WEBAUTHN_RP_ID?.trim() || parsed.hostname;
  return {
    rpId,
    expectedOrigin: `${parsed.protocol}//${parsed.host}`,
  };
}

/**
 * Verifies a WebAuthn cryptographic assertion signature over
 * `authenticatorData || SHA256(clientDataJSON)` using Node's standard `crypto.verify`.
 */
export function verifyWebAuthnSignature(params: {
  publicKeySpkiB64: string;
  algorithm: -7 | -257 | -8;
  authenticatorData: Buffer;
  clientDataJSON: Buffer;
  signature: Buffer;
}): boolean {
  const clientDataHash = crypto
    .createHash("sha256")
    .update(params.clientDataJSON)
    .digest();
  const signedPayload = Buffer.concat([
    params.authenticatorData,
    clientDataHash,
  ]);
  const keyObj = crypto.createPublicKey({
    key: Buffer.from(params.publicKeySpkiB64, "base64"),
    format: "der",
    type: "spki",
  });

  if (params.algorithm === -8) {
    // Ed25519 (EdDSA) signs raw message without separate digest algorithm
    return crypto.verify(null, signedPayload, keyObj, params.signature);
  }
  if (params.algorithm === -7) {
    // ES256 (ECDSA P-256 + SHA-256, ASN.1 DER signature per W3C WebAuthn spec)
    return crypto.verify("sha256", signedPayload, keyObj, params.signature);
  }
  if (params.algorithm === -257) {
    // RS256 (RSASSA-PKCS1-v1_5 + SHA-256)
    return crypto.verify("sha256", signedPayload, keyObj, params.signature);
  }
  return false;
}

export class WebAuthnService {
  /**
   * Step 1 (Registration): Issues a signed single-use WebAuthn registration challenge.
   * Enforces post-vote biometric lock so voters cannot enroll new credentials after voting.
   */
  static async generateRegistrationOptions(params: {
    user: User;
    originHeader?: string;
  }) {
    const hasVoted = hasUserVotedInAnyElection(
      params.user.id,
      Database.getElections(),
      Database.getVotes(),
      Database.getVoterParticipationsSync(),
    );
    if (hasVoted) {
      throw Object.assign(
        new Error(
          "Platform biometric credentials cannot be enrolled after casting a ballot.",
        ),
        { status: 403, code: "BIOMETRIC_LOCKED_AFTER_VOTE" },
      );
    }

    const { rpId, expectedOrigin } = resolveWebAuthnRpAndOrigin(
      params.originHeader,
    );
    const challenge = toBase64Url(crypto.randomBytes(32));
    const challengeId = `wac_${crypto.randomUUID()}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS);

    await Database.upsertWebAuthnChallenge({
      id: challengeId,
      userId: params.user.id,
      electionId: null,
      purpose: "register",
      challenge,
      rpId,
      expectedOrigin,
      expiresAt,
      consumedAt: null,
      createdAt: now.toISOString(),
    });

    const existing = await Database.getWebAuthnCredentialsByUser(params.user.id);

    return {
      challengeId,
      modalityClaim: "PLATFORM_BIOMETRIC_AUTHENTICATION" as const,
      publicKey: {
        challenge,
        rp: { name: "VoTex Election Platform", id: rpId },
        user: {
          id: toBase64Url(Buffer.from(params.user.id, "utf8")),
          name: params.user.email || params.user.username,
          displayName: params.user.fullName || params.user.username,
        },
        pubKeyCredParams: [
          { type: "public-key", alg: -7 }, // ES256 (P-256)
          { type: "public-key", alg: -8 }, // EdDSA (Ed25519)
          { type: "public-key", alg: -257 }, // RS256
        ],
        timeout: CHALLENGE_TTL_MS,
        authenticatorSelection: {
          authenticatorAttachment: "platform",
          userVerification: "required",
          residentKey: "preferred",
        },
        attestation: "none",
        excludeCredentials: existing
          .filter((c) => c.status === "active")
          .map((c) => ({ id: c.credentialId, type: "public-key" })),
      },
    };
  }

  /**
   * Step 2 (Registration): Atomically consumes registration challenge, verifies
   * clientDataJSON (type, challenge, origin), authenticatorData (rpIdHash, UP+UV),
   * and SPKI public key, then persists ONLY the public key (ZERO fingerprint templates).
   */
  static async verifyRegistrationResponse(params: {
    user: User;
    challengeId: string;
    credentialId: string;
    publicKeySpkiB64: string;
    algorithm: -7 | -257 | -8;
    clientDataJSONB64Url: string;
    authenticatorDataB64Url: string;
    transports?: string[];
    deviceLabel?: string;
  }): Promise<WebAuthnCredentialRecord> {
    const consumed = await Database.consumeWebAuthnChallengeAtomic(
      params.challengeId,
      params.user.id,
      "register",
    );
    if (!consumed) {
      throw Object.assign(
        new Error("Registration challenge is invalid, expired, or already used."),
        { status: 403, code: "WEBAUTHN_CHALLENGE_INVALID" },
      );
    }

    const clientDataBuf = fromBase64Url(params.clientDataJSONB64Url);
    let clientData: { type?: string; challenge?: string; origin?: string };
    try {
      clientData = JSON.parse(clientDataBuf.toString("utf8"));
    } catch {
      throw Object.assign(new Error("Malformed clientDataJSON."), {
        status: 400,
        code: "WEBAUTHN_INVALID_CLIENT_DATA",
      });
    }

    if (
      clientData.type !== "webauthn.create" ||
      clientData.challenge !== consumed.challenge ||
      clientData.origin !== consumed.expectedOrigin
    ) {
      throw Object.assign(
        new Error("WebAuthn clientDataJSON type, challenge, or origin mismatch."),
        { status: 403, code: "WEBAUTHN_CLIENT_DATA_MISMATCH" },
      );
    }

    const authData = fromBase64Url(params.authenticatorDataB64Url);
    if (authData.length < 37) {
      throw Object.assign(new Error("Malformed WebAuthn authenticatorData."), {
        status: 400,
        code: "WEBAUTHN_INVALID_AUTH_DATA",
      });
    }

    const expectedRpHash = crypto
      .createHash("sha256")
      .update(consumed.rpId, "utf8")
      .digest();
    if (!crypto.timingSafeEqual(authData.subarray(0, 32), expectedRpHash)) {
      throw Object.assign(new Error("WebAuthn rpIdHash verification failed."), {
        status: 403,
        code: "WEBAUTHN_RPID_MISMATCH",
      });
    }

    const flags = authData[32];
    const userPresent = Boolean(flags & FLAG_USER_PRESENT);
    const userVerified = Boolean(flags & FLAG_USER_VERIFIED);
    if (!userPresent || !userVerified) {
      throw Object.assign(
        new Error(
          "Platform authenticator did not confirm User Presence (UP) and User Verification (UV).",
        ),
        { status: 403, code: "WEBAUTHN_USER_VERIFICATION_REQUIRED" },
      );
    }

    const signCount = authData.readUInt32BE(33);

    // Validate SPKI DER public key structure via Node crypto before storing
    try {
      crypto.createPublicKey({
        key: Buffer.from(params.publicKeySpkiB64, "base64"),
        format: "der",
        type: "spki",
      });
    } catch {
      throw Object.assign(new Error("Invalid public key SPKI format."), {
        status: 400,
        code: "WEBAUTHN_INVALID_PUBLIC_KEY",
      });
    }

    const record: WebAuthnCredentialRecord = {
      id: `wcred_${crypto.randomUUID()}`,
      userId: params.user.id,
      credentialId: params.credentialId,
      publicKeySpkiB64: params.publicKeySpkiB64,
      algorithm: params.algorithm,
      counter: signCount,
      transports: Array.isArray(params.transports) ? params.transports : ["internal"],
      authenticatorAttachment: "platform",
      modalityClaim: "PLATFORM_BIOMETRIC_AUTHENTICATION",
      deviceLabel: (params.deviceLabel || "Platform Biometric Authenticator").slice(0, 80),
      status: "active",
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    };

    await Database.upsertWebAuthnCredential(record);
    return record;
  }

  /**
   * Step 1 (Election Auth): Issues an election-scoped single-use WebAuthn assertion challenge.
   */
  static async generateAuthenticationOptions(params: {
    user: User;
    electionId: string;
    originHeader?: string;
  }) {
    const credentials = (
      await Database.getWebAuthnCredentialsByUser(params.user.id)
    ).filter((c) => c.status === "active");

    if (credentials.length === 0) {
      throw Object.assign(
        new Error(
          "No active platform biometric credential is enrolled for this account.",
        ),
        { status: 404, code: "NO_PLATFORM_CREDENTIAL_ENROLLED" },
      );
    }

    const { rpId, expectedOrigin } = resolveWebAuthnRpAndOrigin(
      params.originHeader,
    );
    const challenge = toBase64Url(crypto.randomBytes(32));
    const challengeId = `wac_${crypto.randomUUID()}`;
    const now = new Date();

    await Database.upsertWebAuthnChallenge({
      id: challengeId,
      userId: params.user.id,
      electionId: params.electionId,
      purpose: "authenticate",
      challenge,
      rpId,
      expectedOrigin,
      expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS),
      consumedAt: null,
      createdAt: now.toISOString(),
    });

    return {
      challengeId,
      electionId: params.electionId,
      modalityClaim: "PLATFORM_BIOMETRIC_AUTHENTICATION" as const,
      publicKey: {
        challenge,
        rpId,
        timeout: CHALLENGE_TTL_MS,
        userVerification: "required",
        allowCredentials: credentials.map((c) => ({
          id: c.credentialId,
          type: "public-key",
          transports: c.transports,
        })),
      },
    };
  }

  /**
   * Step 2 (Election Auth): Atomically consumes challenge, verifies assertion signature,
   * checks UP+UV flags and monotonic signCount (clone detection), and mints an
   * election-scoped single-use `webauthnAssertionId` for voting.
   */
  static async verifyAuthenticationResponse(params: {
    user: User;
    electionId: string;
    challengeId: string;
    credentialId: string;
    clientDataJSONB64Url: string;
    authenticatorDataB64Url: string;
    signatureB64Url: string;
  }): Promise<WebAuthnVerifiedAssertion> {
    const consumed = await Database.consumeWebAuthnChallengeAtomic(
      params.challengeId,
      params.user.id,
      "authenticate",
      params.electionId,
    );
    if (!consumed) {
      throw Object.assign(
        new Error("Authentication challenge is invalid, expired, or already used."),
        { status: 403, code: "WEBAUTHN_CHALLENGE_INVALID" },
      );
    }

    const cred = await Database.getWebAuthnCredentialById(
      params.credentialId,
      params.user.id,
    );
    if (!cred || cred.status !== "active") {
      throw Object.assign(
        new Error("Platform biometric credential is unknown or has been revoked."),
        { status: 403, code: "WEBAUTHN_CREDENTIAL_REVOKED_OR_UNKNOWN" },
      );
    }

    const clientDataBuf = fromBase64Url(params.clientDataJSONB64Url);
    let clientData: { type?: string; challenge?: string; origin?: string };
    try {
      clientData = JSON.parse(clientDataBuf.toString("utf8"));
    } catch {
      throw Object.assign(new Error("Malformed clientDataJSON."), {
        status: 400,
        code: "WEBAUTHN_INVALID_CLIENT_DATA",
      });
    }

    if (
      clientData.type !== "webauthn.get" ||
      clientData.challenge !== consumed.challenge ||
      clientData.origin !== consumed.expectedOrigin
    ) {
      throw Object.assign(
        new Error("WebAuthn assertion clientDataJSON mismatch."),
        { status: 403, code: "WEBAUTHN_CLIENT_DATA_MISMATCH" },
      );
    }

    const authData = fromBase64Url(params.authenticatorDataB64Url);
    if (authData.length < 37) {
      throw Object.assign(new Error("Malformed authenticatorData."), {
        status: 400,
        code: "WEBAUTHN_INVALID_AUTH_DATA",
      });
    }

    const expectedRpHash = crypto
      .createHash("sha256")
      .update(consumed.rpId, "utf8")
      .digest();
    if (!crypto.timingSafeEqual(authData.subarray(0, 32), expectedRpHash)) {
      throw Object.assign(new Error("WebAuthn rpIdHash mismatch."), {
        status: 403,
        code: "WEBAUTHN_RPID_MISMATCH",
      });
    }

    const flags = authData[32];
    if (!(flags & FLAG_USER_PRESENT) || !(flags & FLAG_USER_VERIFIED)) {
      throw Object.assign(
        new Error("Platform authenticator did not confirm user verification (UV)."),
        { status: 403, code: "WEBAUTHN_USER_VERIFICATION_REQUIRED" },
      );
    }

    const newCounter = authData.readUInt32BE(33);
    // Cloned authenticator detection per W3C WebAuthn §7.2 step 21
    if ((newCounter > 0 || cred.counter > 0) && newCounter <= cred.counter) {
      throw Object.assign(
        new Error(
          "WebAuthn signCount rollback detected (possible cloned credential). Authentication rejected.",
        ),
        { status: 403, code: "WEBAUTHN_CLONE_DETECTED" },
      );
    }

    const signatureValid = verifyWebAuthnSignature({
      publicKeySpkiB64: cred.publicKeySpkiB64,
      algorithm: cred.algorithm,
      authenticatorData: authData,
      clientDataJSON: clientDataBuf,
      signature: fromBase64Url(params.signatureB64Url),
    });

    if (!signatureValid) {
      throw Object.assign(
        new Error("WebAuthn cryptographic signature verification failed."),
        { status: 403, code: "WEBAUTHN_SIGNATURE_INVALID" },
      );
    }

    // Update monotonic counter & lastUsedAt
    await Database.upsertWebAuthnCredential({
      ...cred,
      counter: newCounter,
      lastUsedAt: new Date().toISOString(),
    });

    const now = new Date();
    const assertion: WebAuthnVerifiedAssertion = {
      id: `wass_${crypto.randomUUID()}`,
      userId: params.user.id,
      electionId: params.electionId,
      credentialId: cred.credentialId,
      modalityClaim: "PLATFORM_BIOMETRIC_AUTHENTICATION",
      userVerified: true,
      verifiedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ASSERTION_TTL_MS),
      consumedAt: null,
    };

    await Database.upsertWebAuthnAssertion(assertion);
    return assertion;
  }

  static async revokeCredential(userId: string, credentialRecordId: string): Promise<boolean> {
    const creds = await Database.getWebAuthnCredentialsByUser(userId);
    const target = creds.find(
      (c) => c.id === credentialRecordId || c.credentialId === credentialRecordId,
    );
    if (!target) return false;
    await Database.upsertWebAuthnCredential({
      ...target,
      status: "revoked",
      revokedAt: new Date().toISOString(),
    });
    return true;
  }

  static async consumeVerifiedAssertionAtomic(
    assertionId: string,
    userId: string,
    electionId: string,
  ): Promise<boolean> {
    const consumed = await Database.consumeWebAuthnAssertionAtomic(
      assertionId,
      userId,
      electionId,
    );
    return Boolean(consumed);
  }
}
