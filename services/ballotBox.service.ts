/**
 * VoTex Anonymous Ballot Box, Participation Roll & Sealed Tally Service (Stage C)
 *
 * Enforces hard cryptographic and relational separation between:
 *  1. Voter Participation Roll (`voter_participations`):
 *     - Election-scoped duplicate-vote prevention via UNIQUE(electionId, voterCommitmentHash)
 *     - Stores ZERO candidateId, ZERO ballotId, ZERO encryptedBallot, ZERO verificationId
 *  2. Unlinkable One-Time Voting Tokens (`voting_tokens`):
 *     - 256-bit CSPRNG token stored ONLY as SHA-256(token) with electionId + expiresAt
 *     - Stores ZERO userId, ZERO voterCommitmentHash, ZERO verificationId, ZERO ballotId
 *  3. Anonymous Sealed Ballot Box (`anonymous_ballots`):
 *     - AES-256-GCM authenticated encryption (or RSA-OAEP-SHA256 hybrid when sealed tally
 *       public key is configured) with AAD = `${electionId}|${ballotId}|${keyId}|v2`
 *     - Full-field HMAC-SHA256 integrity tag covering every security-relevant ballot field
 *     - Coarse 15-minute UTC submission bucket (never millisecond timestamp)
 *     - Stores ZERO candidateId, ZERO anonymousVoterHash, ZERO userId, ZERO deviceInfo
 *  4. Post-Close Sealed Tally Ceremony (`election_tallies`):
 *     - Decrypts and verifies every ballot's HMAC + AES-GCM auth tag ONLY after election closes
 *
 * Residual Threat Model Honesty:
 *  - Eliminates DB/DBA/backup/auditor/admin-API voter-to-ballot linkage completely (even with
 *    VOTE_HMAC_SECRET compromise).
 *  - In a single-process monolith, a live active attacker with root memory/wiretap access on
 *    the Express server could still observe IP timing between Phase 1 and Phase 2; full
 *    malicious-server blindness requires separate Registrar & Ballot-Box deployments with
 *    RFC 9474 blind signatures and M-of-N threshold decryption.
 */

import crypto from "crypto";
import {
  Database,
  type AnonymousBallot,
  type ElectionTally,
  type VoterParticipation,
} from "../src/db/dbService.js";
import {
  computeLegacyVoterCommitmentHash,
  computeVoterCommitmentHash,
} from "../utils/biometricSanitizer.js";
import { FaceVerificationService } from "./faceVerification.service.js";
import { FallbackVerificationService } from "./fallbackVerification.service.js";
import { toDate } from "../utils/dateUtils.js";

const BALLOT_SCHEMA_VERSION = "v2" as const;
const DEFAULT_KEY_ID = "ek-hkdf-v2";
const VOTING_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 minutes
const COARSE_BUCKET_MINUTES = 15;

export type VerificationChannel =
  | "face"
  | "platform_biometric"
  | "fingerprint"
  | "supervised_fallback";

export interface BallotVerificationAuthInput {
  channel: VerificationChannel;
  faceVerificationId?: string;
  rawFallbackToken?: string;
  webauthnAssertionId?: string;
}

export interface IssuedVotingTokenResult {
  participationCode: string;
  participatedBucket: string;
  votingToken: string;
  expiresAt: string;
  electionId: string;
}

export interface CastAnonymousBallotResult {
  ballotCommitHash: string;
  electionId: string;
  submittedBucket: string;
  totalParticipations: number;
}

function resolveBallotEncryptionSecret(): string {
  const configured = process.env.BALLOT_ENCRYPTION_SECRET?.trim();
  if (configured && configured.length >= 32) return configured;
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "BALLOT_ENCRYPTION_SECRET (>= 32 chars) must be configured in production.",
    );
  }
  return (
    configured ||
    "dev-only-ballot-encryption-secret-must-be-at-least-32-chars"
  );
}

function resolveVoteHmacSecret(): string {
  const configured = process.env.VOTE_HMAC_SECRET?.trim();
  if (configured && configured.length >= 32) return configured;
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "VOTE_HMAC_SECRET (>= 32 chars) must be configured in production.",
    );
  }
  return (
    configured || "dev-only-vote-hmac-secret-change-before-production"
  );
}

function deriveElectionAesKey(electionId: string, keyId: string): Buffer {
  const ikm = Buffer.from(resolveBallotEncryptionSecret(), "utf8");
  const salt = Buffer.from(`votex-ballot-aes-${BALLOT_SCHEMA_VERSION}`, "utf8");
  const info = Buffer.from(`election:${electionId}|key:${keyId}`, "utf8");
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, 32));
}

function deriveBallotIntegrityKey(electionId: string): Buffer {
  const ikm = Buffer.from(resolveVoteHmacSecret(), "utf8");
  const salt = Buffer.from(
    `votex-ballot-integrity-${BALLOT_SCHEMA_VERSION}`,
    "utf8",
  );
  const info = Buffer.from(`election:${electionId}|integrity`, "utf8");
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, 32));
}

export function toCoarseTimeBucket(
  date: Date = new Date(),
  bucketMinutes: number = COARSE_BUCKET_MINUTES,
): string {
  const ms = bucketMinutes * 60 * 1000;
  const floored = Math.floor(date.getTime() / ms) * ms;
  return new Date(floored).toISOString();
}

export function hashVotingToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function buildBallotAad(
  electionId: string,
  ballotId: string,
  keyId: string,
): Buffer {
  return Buffer.from(
    `${electionId}|${ballotId}|${keyId}|${BALLOT_SCHEMA_VERSION}`,
    "utf8",
  );
}

function buildBallotIntegrityCanonical(ballot: {
  id: string;
  electionId: string;
  keyId: string;
  encryptedBallot: string;
  submittedBucket: string;
  schemaVersion: string;
}): string {
  return [
    ballot.id,
    ballot.electionId,
    ballot.keyId,
    ballot.encryptedBallot,
    ballot.submittedBucket,
    ballot.schemaVersion,
  ].join("|");
}

export class BallotBoxService {
  /**
   * Seals an anonymous ballot with AES-256-GCM (or RSA-OAEP-SHA256 hybrid if
   * ELECTION_TALLY_PUBLIC_KEY_PEM is configured) + full-field HMAC-SHA256.
   * Accepts ZERO voter identity, ZERO verification ID, ZERO deviceInfo.
   */
  static sealAnonymousBallot(params: {
    electionId: string;
    candidateId: string;
    now?: Date;
  }): AnonymousBallot {
    const ballotId = `blt_${crypto.randomUUID()}`;
    const submittedBucket = toCoarseTimeBucket(params.now || new Date());
    const rsaPubPem = process.env.ELECTION_TALLY_PUBLIC_KEY_PEM?.trim();
    const keyId = rsaPubPem ? "ek-rsa-oaep-v2" : DEFAULT_KEY_ID;
    const aad = buildBallotAad(params.electionId, ballotId, keyId);

    // Random padding nonce prevents length/pattern analysis across candidate IDs
    const payloadJson = JSON.stringify({
      candidateId: params.candidateId,
      pad: crypto.randomBytes(16).toString("hex"),
    });

    const iv = crypto.randomBytes(12);
    let encryptedBallot: string;

    if (rsaPubPem) {
      const dek = crypto.randomBytes(32);
      try {
        const cipher = crypto.createCipheriv("aes-256-gcm", dek, iv, {
          authTagLength: 16,
        });
        cipher.setAAD(aad);
        const ciphertext = Buffer.concat([
          cipher.update(payloadJson, "utf8"),
          cipher.final(),
        ]);
        const authTag = cipher.getAuthTag();
        const wrappedDek = crypto.publicEncrypt(
          {
            key: rsaPubPem,
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: "sha256",
          },
          dek,
        );
        encryptedBallot = `rsa2:${wrappedDek.toString("base64")}:${iv.toString("hex")}:${authTag.toString("hex")}:${ciphertext.toString("hex")}`;
      } finally {
        dek.fill(0);
      }
    } else {
      const aesKey = deriveElectionAesKey(params.electionId, keyId);
      try {
        const cipher = crypto.createCipheriv("aes-256-gcm", aesKey, iv, {
          authTagLength: 16,
        });
        cipher.setAAD(aad);
        const ciphertext = Buffer.concat([
          cipher.update(payloadJson, "utf8"),
          cipher.final(),
        ]);
        const authTag = cipher.getAuthTag();
        encryptedBallot = `v2:${iv.toString("hex")}:${authTag.toString("hex")}:${ciphertext.toString("hex")}`;
      } finally {
        aesKey.fill(0);
      }
    }

    const canonical = buildBallotIntegrityCanonical({
      id: ballotId,
      electionId: params.electionId,
      keyId,
      encryptedBallot,
      submittedBucket,
      schemaVersion: BALLOT_SCHEMA_VERSION,
    });
    const ballotCommitHash = crypto
      .createHash("sha256")
      .update(canonical, "utf8")
      .digest("hex");

    const integrityKey = deriveBallotIntegrityKey(params.electionId);
    let integrityHmac: string;
    try {
      integrityHmac = crypto
        .createHmac("sha256", integrityKey)
        .update(canonical, "utf8")
        .digest("hex");
    } finally {
      integrityKey.fill(0);
    }

    return {
      id: ballotId,
      electionId: params.electionId,
      keyId,
      encryptedBallot,
      ballotCommitHash,
      integrityHmac,
      submittedBucket,
      schemaVersion: BALLOT_SCHEMA_VERSION,
    };
  }

  /**
   * Cryptographically verifies an anonymous ballot's commit hash and full-field
   * HMAC-SHA256 signature using constant-time comparison, and verifies that the
   * ballot contains zero prohibited voter-identifying fields.
   */
  static verifyBallotEnvelopeIntegrity(ballot: AnonymousBallot): {
    valid: boolean;
    reason?: string;
  } {
    if (!ballot || typeof ballot !== "object") {
      return { valid: false, reason: "Missing ballot object" };
    }
    const raw = ballot as unknown as Record<string, unknown>;
    const forbiddenFields = [
      "candidateId",
      "anonymousVoterHash",
      "voterCommitmentHash",
      "userId",
      "deviceInfo",
      "email",
      "mobile",
      "faceVerificationId",
      "fallbackRequestId",
    ];
    for (const field of forbiddenFields) {
      if (raw[field] !== undefined && raw[field] !== null && raw[field] !== "") {
        return {
          valid: false,
          reason: `Ballot anonymity invariant violated: prohibited field '${field}' present`,
        };
      }
    }

    if (
      !ballot.id ||
      !ballot.electionId ||
      !ballot.keyId ||
      !ballot.encryptedBallot ||
      !ballot.submittedBucket ||
      !ballot.ballotCommitHash ||
      !ballot.integrityHmac
    ) {
      return { valid: false, reason: "Missing required cryptographic ballot fields" };
    }

    const canonical = buildBallotIntegrityCanonical({
      id: ballot.id,
      electionId: ballot.electionId,
      keyId: ballot.keyId,
      encryptedBallot: ballot.encryptedBallot,
      submittedBucket: ballot.submittedBucket,
      schemaVersion: ballot.schemaVersion || BALLOT_SCHEMA_VERSION,
    });

    const expectedCommit = crypto
      .createHash("sha256")
      .update(canonical, "utf8")
      .digest("hex");
    if (
      ballot.ballotCommitHash.length !== expectedCommit.length ||
      !crypto.timingSafeEqual(
        Buffer.from(ballot.ballotCommitHash, "hex"),
        Buffer.from(expectedCommit, "hex"),
      )
    ) {
      return { valid: false, reason: "Ballot commit SHA-256 mismatch" };
    }

    const integrityKey = deriveBallotIntegrityKey(ballot.electionId);
    try {
      const expectedHmac = crypto
        .createHmac("sha256", integrityKey)
        .update(canonical, "utf8")
        .digest("hex");
      const actualBuf = Buffer.from(ballot.integrityHmac, "hex");
      const expectedBuf = Buffer.from(expectedHmac, "hex");
      if (
        actualBuf.length !== expectedBuf.length ||
        !crypto.timingSafeEqual(actualBuf, expectedBuf)
      ) {
        return { valid: false, reason: "Ballot integrity HMAC mismatch" };
      }
    } finally {
      integrityKey.fill(0);
    }

    return { valid: true };
  }

  /**
   * Verifies full-field HMAC + commit hash AND authenticates & decrypts the
   * AES-256-GCM (or RSA-OAEP hybrid) ballot ciphertext. Used ONLY during
   * official post-close tallying or cryptographic integrity audits.
   */
  static verifyAndDecryptAnonymousBallot(ballot: AnonymousBallot): {
    valid: boolean;
    candidateId?: string;
    reason?: string;
  } {
    const envCheck = this.verifyBallotEnvelopeIntegrity(ballot);
    if (!envCheck.valid) {
      return { valid: false, reason: envCheck.reason };
    }

    const aad = buildBallotAad(ballot.electionId, ballot.id, ballot.keyId);
    const parts = ballot.encryptedBallot.split(":");

    try {
      let key: Buffer;
      let ivHex: string;
      let tagHex: string;
      let ctHex: string;

      if (parts[0] === "rsa2" && parts.length === 5) {
        const rsaPrivPem = process.env.ELECTION_TALLY_PRIVATE_KEY_PEM?.trim();
        if (!rsaPrivPem) {
          return {
            valid: false,
            reason: "ELECTION_TALLY_PRIVATE_KEY_PEM is required to decrypt RSA-sealed ballots",
          };
        }
        key = crypto.privateDecrypt(
          {
            key: rsaPrivPem,
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: "sha256",
          },
          Buffer.from(parts[1], "base64"),
        );
        [, , ivHex, tagHex, ctHex] = parts;
      } else if (parts[0] === "v2" && parts.length === 4) {
        key = deriveElectionAesKey(ballot.electionId, ballot.keyId);
        [, ivHex, tagHex, ctHex] = parts;
      } else {
        return { valid: false, reason: "Unsupported encryptedBallot format" };
      }

      try {
        const iv = Buffer.from(ivHex, "hex");
        const authTag = Buffer.from(tagHex, "hex");
        const ciphertext = Buffer.from(ctHex, "hex");
        if (iv.length !== 12 || authTag.length !== 16) {
          return { valid: false, reason: "Invalid AES-GCM IV or auth tag length" };
        }
        const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, {
          authTagLength: 16,
        });
        decipher.setAAD(aad);
        decipher.setAuthTag(authTag);
        const plainBuf = Buffer.concat([
          decipher.update(ciphertext),
          decipher.final(),
        ]);
        const parsed = JSON.parse(plainBuf.toString("utf8")) as {
          candidateId?: string;
        };
        plainBuf.fill(0);
        if (!parsed?.candidateId || typeof parsed.candidateId !== "string") {
          return { valid: false, reason: "Decrypted ballot payload missing candidateId" };
        }
        return { valid: true, candidateId: parsed.candidateId };
      } finally {
        key.fill(0);
      }
    } catch {
      return { valid: false, reason: "AEAD decryption or auth-tag verification failed" };
    }
  }

  /**
   * Checks whether a voter has already participated in `electionId` across
   * `voter_participations` AND historical legacy `votes` (both keyed HMAC and
   * legacy unsalted SHA-256 commitments).
   */
  static async hasVoterParticipated(
    userId: string,
    electionId: string,
  ): Promise<boolean> {
    const keyedHash = computeVoterCommitmentHash(userId, electionId);
    const legacyHash = computeLegacyVoterCommitmentHash(userId, electionId);
    return Database.hasVoterParticipated(electionId, keyedHash, legacyHash);
  }

  /**
   * Phase 1 (Authenticated):
   *  1. Verifies election active window & voter has not yet participated
   *  2. Atomically consumes biometric / WebAuthn / fallback authorization FIRST
   *     (aborts immediately with 403 if null — NEVER ignored!)
   *  3. Atomically records election-scoped participation in `voter_participations`
   *     (enforces UNIQUE(electionId, voterCommitmentHash))
   *  4. Issues an unlinkable 256-bit `votingToken` stored ONLY as SHA-256 hash
   *     with ZERO userId/voterHash/verificationId linkage
   */
  static async issueUnlinkableVotingToken(params: {
    userId: string;
    electionId: string;
    auth: BallotVerificationAuthInput;
    consumeWebAuthnAssertion?: (
      assertionId: string,
      userId: string,
      electionId: string,
    ) => Promise<boolean>;
  }): Promise<IssuedVotingTokenResult> {
    const elections = Database.getElections();
    const election = elections.find((e) => e.id === params.electionId);
    if (!election) {
      throw Object.assign(new Error("Target election is unrecognized"), {
        status: 404,
        code: "ERR_ELECTION_NOT_FOUND",
      });
    }
    if (election.status !== "Active") {
      throw Object.assign(
        new Error("This election is currently closed or in draft status"),
        { status: 400, code: "ERR_ELECTION_INACTIVE" },
      );
    }

    const now = new Date();
    const start = toDate(election.startDate) || new Date(0);
    const end = toDate(election.endDate) || new Date(8640000000000000);
    if (now < start) {
      throw Object.assign(
        new Error("Voting window for this election campaign has not opened yet."),
        { status: 400, code: "ERR_WINDOW_NOT_OPEN" },
      );
    }
    if (now > end) {
      throw Object.assign(
        new Error("Voting window for this election campaign has closed."),
        { status: 400, code: "ERR_WINDOW_CLOSED" },
      );
    }

    const keyedHash = computeVoterCommitmentHash(params.userId, params.electionId);
    const legacyHash = computeLegacyVoterCommitmentHash(
      params.userId,
      params.electionId,
    );

    const alreadyParticipated = await Database.hasVoterParticipated(
      params.electionId,
      keyedHash,
      legacyHash,
    );
    if (alreadyParticipated) {
      throw Object.assign(
        new Error("You have already voted in this election."),
        { status: 409, code: "ALREADY_VOTED" },
      );
    }

    // STEP 1: Atomically reserve participation FIRST (unique(electionId, voterCommitmentHash))
    // so concurrent requests from the same voter cannot burn authorization twice or double-vote.
    const participatedBucket = toCoarseTimeBucket(now);
    const participationCode = `PRT-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
    const participation: VoterParticipation = {
      id: `part_${crypto.randomUUID()}`,
      electionId: params.electionId,
      voterCommitmentHash: keyedHash,
      participationCode,
      participatedBucket,
      verificationChannel: params.auth.channel,
      createdAt: participatedBucket, // coarse bucket only — prevents millisecond join
    };

    const insertedParticipation =
      await Database.insertVoterParticipationAtomic(participation);
    if (!insertedParticipation) {
      throw Object.assign(
        new Error("You have already voted in this election."),
        { status: 409, code: "ALREADY_VOTED" },
      );
    }

    // STEP 2: Atomically consume the biometric / WebAuthn / fallback authorization.
    // If consumption returns null (expired, already consumed, revoked, wrong election/user),
    // rollback the participation mark and abort — ZERO voting token issued!
    let consumedOk = false;
    try {
      if (
        params.auth.channel === "supervised_fallback" &&
        params.auth.rawFallbackToken
      ) {
        const consumedFallback =
          await FallbackVerificationService.consumeFallbackTokenAtomic(
            params.auth.rawFallbackToken,
            params.userId,
            params.electionId,
          );
        consumedOk = Boolean(consumedFallback);
      } else if (
        params.auth.channel === "platform_biometric" &&
        params.auth.webauthnAssertionId &&
        params.consumeWebAuthnAssertion
      ) {
        consumedOk = await params.consumeWebAuthnAssertion(
          params.auth.webauthnAssertionId,
          params.userId,
          params.electionId,
        );
      } else if (params.auth.faceVerificationId) {
        const consumedFace = await FaceVerificationService.consumeAtomic(
          params.auth.faceVerificationId,
          params.userId,
          params.electionId,
        );
        consumedOk = Boolean(consumedFace);
      }
    } catch {
      consumedOk = false;
    }

    if (!consumedOk) {
      await Database.rollbackVoterParticipation(participation.id);
      throw Object.assign(
        new Error(
          "Biometric or fallback authorization is expired, revoked, or already consumed. Please re-verify.",
        ),
        { status: 403, code: "AUTHORIZATION_EXPIRED_OR_CONSUMED" },
      );
    }

    // STEP 3: Mint unlinkable 256-bit votingToken stored ONLY as SHA-256 hash
    // with ZERO userId, ZERO voterCommitmentHash, ZERO verificationId!
    const rawVotingToken = `vtk_${crypto.randomBytes(32).toString("hex")}`;
    const tokenHash = hashVotingToken(rawVotingToken);
    const expiresAt = new Date(Date.now() + VOTING_TOKEN_TTL_MS);

    const tokenStored = await Database.insertVotingToken({
      tokenHash,
      electionId: params.electionId,
      expiresAt,
      consumedAt: null,
    });

    if (!tokenStored) {
      await Database.rollbackVoterParticipation(participation.id);
      throw Object.assign(
        new Error("Failed to issue anonymous voting credential safely. Please retry."),
        { status: 500, code: "VOTING_TOKEN_ISSUE_FAILED" },
      );
    }

    return {
      participationCode,
      participatedBucket,
      votingToken: rawVotingToken,
      expiresAt: expiresAt.toISOString(),
      electionId: params.electionId,
    };
  }

  /**
   * Phase 2 (UNAUTHENTICATED — ZERO VOTER IDENTITY):
   * Accepts ONLY { electionId, votingToken, candidateId }.
   * Atomically consumes votingToken BEFORE sealing & inserting into `anonymous_ballots`.
   * NEVER increments `candidate.voteCount` while the election is open!
   */
  static async castAnonymousBallot(params: {
    electionId: string;
    votingToken: string;
    candidateId: string;
  }): Promise<CastAnonymousBallotResult> {
    if (
      !params.electionId ||
      !params.candidateId ||
      typeof params.votingToken !== "string" ||
      !params.votingToken.startsWith("vtk_")
    ) {
      throw Object.assign(
        new Error("Valid electionId, candidateId, and unlinkable votingToken are required."),
        { status: 400, code: "ERR_MISSING_INPUT" },
      );
    }

    const elections = Database.getElections();
    const election = elections.find((e) => e.id === params.electionId);
    if (!election) {
      throw Object.assign(new Error("Target election is unrecognized"), {
        status: 404,
        code: "ERR_ELECTION_NOT_FOUND",
      });
    }
    if (election.status !== "Active") {
      throw Object.assign(
        new Error("This election is currently closed or in draft status"),
        { status: 400, code: "ERR_ELECTION_INACTIVE" },
      );
    }

    const now = new Date();
    const start = toDate(election.startDate) || new Date(0);
    const end = toDate(election.endDate) || new Date(8640000000000000);
    if (now < start || now > end) {
      throw Object.assign(
        new Error("Voting window for this election campaign is not open."),
        { status: 400, code: now < start ? "ERR_WINDOW_NOT_OPEN" : "ERR_WINDOW_CLOSED" },
      );
    }

    const candidates = Database.getCandidates();
    const candidate = candidates.find(
      (c) => c.id === params.candidateId && c.electionId === params.electionId,
    );
    const isApprovedAndVisible =
      candidate &&
      (candidate.status === "Approved" || candidate.status === "Verified") &&
      candidate.isVisible !== false;
    if (!candidate || !isApprovedAndVisible) {
      throw Object.assign(
        new Error("Selected candidate is not eligible or approved for this election."),
        { status: 400, code: "ERR_CANDIDATE_INELIGIBLE" },
      );
    }

    // STEP 1: Atomically consume unlinkable voting token (enforcing expiresAt > now inside DB)
    const tokenHash = hashVotingToken(params.votingToken);
    const consumedToken = await Database.consumeVotingTokenAtomic(
      tokenHash,
      params.electionId,
    );
    if (!consumedToken) {
      throw Object.assign(
        new Error("Voting token is invalid, expired, wrong-election, or already used."),
        { status: 403, code: "INVALID_OR_CONSUMED_VOTING_TOKEN" },
      );
    }

    // STEP 2: Seal and insert anonymous ballot (zero voter ID, zero plaintext candidateId!)
    const ballot = this.sealAnonymousBallot({
      electionId: params.electionId,
      candidateId: params.candidateId,
      now,
    });

    const inserted = await Database.insertAnonymousBallot(ballot);
    if (!inserted) {
      // Recoverable failure: unconsume token so voter is not disenfranchised by transient DB error
      await Database.rollbackVotingTokenConsumption(tokenHash, params.electionId);
      throw Object.assign(
        new Error("Failed to record sealed ballot securely. Please retry."),
        { status: 500, code: "ERR_DATABASE" },
      );
    }

    // STEP 3: Atomic $inc on aggregate election turnout ONLY (NEVER candidate.voteCount!)
    const totalParticipations =
      await Database.incrementElectionTurnoutAtomic(params.electionId);

    return {
      ballotCommitHash: ballot.ballotCommitHash,
      electionId: params.electionId,
      submittedBucket: ballot.submittedBucket,
      totalParticipations,
    };
  }

  /**
   * Phase 3: Official Post-Close Sealed Tally Ceremony.
   * Refuses to execute while election is still Active/Draft/Scheduled.
   * Cryptographically authenticates and decrypts every ballot in `anonymous_ballots`.
   */
  static async executeSealedTally(params: {
    electionId: string;
    officerId: string;
  }): Promise<ElectionTally> {
    const elections = Database.getElections();
    const election = elections.find((e) => e.id === params.electionId);
    if (!election) {
      throw Object.assign(new Error("Election not found"), {
        status: 404,
        code: "ELECTION_NOT_FOUND",
      });
    }
    if (!["Closed", "Published"].includes(election.status)) {
      throw Object.assign(
        new Error(
          "Ballots remain sealed while the election is active or draft. Close the election before executing the official tally.",
        ),
        { status: 403, code: "ELECTION_STILL_ACTIVE" },
      );
    }

    const ballots = await Database.getAnonymousBallots(params.electionId);
    const participations = await Database.getVoterParticipations(params.electionId);
    const legacyVotes = Database.getVotes().filter(
      (v) => v.electionId === params.electionId,
    );

    const countsByCandidate: Record<string, number> = {};
    let totalValidBallots = 0;
    let totalInvalidBallots = 0;
    const seenBallotIds = new Set<string>();
    const seenCommitHashes = new Set<string>();

    for (const ballot of ballots) {
      if (
        seenBallotIds.has(ballot.id) ||
        seenCommitHashes.has(ballot.ballotCommitHash)
      ) {
        totalInvalidBallots++;
        continue;
      }
      seenBallotIds.add(ballot.id);
      seenCommitHashes.add(ballot.ballotCommitHash);

      const dec = this.verifyAndDecryptAnonymousBallot(ballot);
      if (!dec.valid || !dec.candidateId) {
        totalInvalidBallots++;
        continue;
      }
      totalValidBallots++;
      countsByCandidate[dec.candidateId] =
        (countsByCandidate[dec.candidateId] || 0) + 1;
    }

    // Include legacy archive votes only for historical pre-Stage-C elections
    for (const lv of legacyVotes) {
      if (lv.candidateId) {
        totalValidBallots++;
        countsByCandidate[lv.candidateId] =
          (countsByCandidate[lv.candidateId] || 0) + 1;
      }
    }

    const totalParticipations = participations.length + legacyVotes.length;
    const countInvariantHolds = totalValidBallots <= totalParticipations;
    const integrityVerified = totalInvalidBallots === 0 && countInvariantHolds;

    const talliedAt = new Date().toISOString();
    const tallyDigest = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          electionId: params.electionId,
          totalParticipations,
          totalValidBallots,
          totalInvalidBallots,
          countsByCandidate,
          integrityVerified,
        }),
      )
      .digest("hex");

    const tally: ElectionTally = {
      id: `tly_${params.electionId}`,
      electionId: params.electionId,
      status: "tallied",
      totalParticipations,
      totalValidBallots,
      totalInvalidBallots,
      countsByCandidate,
      integrityVerified,
      talliedAt,
      talliedByOfficerId: params.officerId,
      tallyDigest,
    };

    await Database.saveElectionTally(tally);

    // Update cached candidate counts ONLY after official post-close sealed tally
    const candidates = Database.getCandidates();
    let changed = false;
    for (const c of candidates) {
      if (c.electionId === params.electionId) {
        c.voteCount = countsByCandidate[c.id] || 0;
        changed = true;
      }
    }
    if (changed) {
      await Database.saveCandidates(candidates);
    }

    return tally;
  }

  /**
   * Cryptographic end-to-end audit across all anonymous ballots & participations.
   * Recomputes every commit hash, HMAC-SHA256, and AEAD auth tag, and checks
   * ballot-count <= participation-count invariants per election.
   */
  static async verifySystemBallotIntegrity(): Promise<{
    status: "valid" | "warning" | "invalid";
    checks: string[];
    totalAnonymousBallots: number;
    invalidBallots: number;
    duplicateParticipations: number;
  }> {
    const checks: string[] = [];
    let status: "valid" | "warning" | "invalid" = "valid";

    const ballots = await Database.getAnonymousBallots();
    const participations = await Database.getVoterParticipations();

    const partPairs = new Set<string>();
    const partCountByElection = new Map<string, number>();
    let duplicateParticipations = 0;

    for (const p of participations) {
      const pair = `${p.electionId}:${p.voterCommitmentHash}`;
      if (partPairs.has(pair)) duplicateParticipations++;
      partPairs.add(pair);
      partCountByElection.set(
        p.electionId,
        (partCountByElection.get(p.electionId) || 0) + 1,
      );
    }

    let invalidBallots = 0;
    const ballotCountByElection = new Map<string, number>();
    const seenIds = new Set<string>();
    const seenCommits = new Set<string>();

    for (const b of ballots) {
      if (seenIds.has(b.id) || seenCommits.has(b.ballotCommitHash)) {
        invalidBallots++;
        continue;
      }
      seenIds.add(b.id);
      seenCommits.add(b.ballotCommitHash);
      const check = this.verifyAndDecryptAnonymousBallot(b);
      if (!check.valid) {
        invalidBallots++;
      }
      ballotCountByElection.set(
        b.electionId,
        (ballotCountByElection.get(b.electionId) || 0) + 1,
      );
    }

    let excessBallotElections = 0;
    for (const [electionId, bCount] of ballotCountByElection.entries()) {
      const pCount = partCountByElection.get(electionId) || 0;
      if (bCount > pCount) {
        excessBallotElections++;
        checks.push(
          `CRITICAL: Election ${electionId} has ${bCount} anonymous ballot(s) exceeding ${pCount} voter participation record(s).`,
        );
      }
    }

    if (
      duplicateParticipations > 0 ||
      invalidBallots > 0 ||
      excessBallotElections > 0
    ) {
      status = "invalid";
      if (duplicateParticipations > 0) {
        checks.push(
          `Detected ${duplicateParticipations} duplicate voter participation record(s).`,
        );
      }
      if (invalidBallots > 0) {
        checks.push(
          `Detected ${invalidBallots} anonymous ballot(s) failing cryptographic HMAC/AEAD/anonymity verification.`,
        );
      }
    } else {
      checks.push(
        `Cryptographically verified ${ballots.length} anonymous ballot(s) (SHA-256 commit, HMAC-SHA256, AES-256-GCM AAD/tag, zero voter linkage) against ${participations.length} unique participation record(s).`,
      );
    }

    return {
      status,
      checks,
      totalAnonymousBallots: ballots.length,
      invalidBallots,
      duplicateParticipations,
    };
  }
}
