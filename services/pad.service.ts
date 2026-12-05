import crypto from "crypto";
import { Database } from "../src/db/dbService.js";
import { CacheService } from "./cache.service.js";
import { ModelRegistryService } from "./modelRegistry.service.js";
import { FrameSanitizerService } from "./frameSanitizer.service.js";
import {
  ChallengeAction,
  DOCUMENTED_PAD_ATTACK_LIMITATIONS,
  getBiometricProvider,
  PadDecision,
  ProviderExtractedEmbedding,
} from "./biometricProvider.service.js";
import type { SimilarityMetric } from "./biometricVault.service.js";

export type ChallengeStatus =
  | "ISSUED"
  | "PASSED"
  | "FAILED_ACTION"
  | "FAILED_TIMING"
  | "EXPIRED"
  | "REPLAYED"
  | "INCONCLUSIVE"
  | "FAILED_PAD";

export interface FaceChallengeRecord {
  id: string;
  verificationId: string;
  userId: string;
  electionId: string;
  nonce: string;
  actions: ChallengeAction[];
  issuedAt: string;
  expiresAt: string;
  hmac: string;
  status: "Issued" | "Consumed" | "Superseded" | "Expired";
  consumedAt: string | null;
  challengeOutcome?: ChallengeStatus;
  padDecision?: PadDecision;
}

export interface ServerVerifiedSessionEmbeddings {
  verificationId: string;
  challengeId: string;
  userId: string;
  electionId: string;
  recognitionModelId: string;
  recognitionModelVersion: string;
  embeddingDim: number;
  metric: SimilarityMetric;
  embeddings: ProviderExtractedEmbedding[];
  padDecision: PadDecision;
  padModelVersion: string;
  spoofProbability: number | null;
  challengeStatus: ChallengeStatus;
  detectionConfidence: number;
  expiresAtMs: number;
}

// Ephemeral in-process store for server-extracted embeddings (never written to DB, TTL-evicted)
const ephemeralServerEmbeddings = new Map<string, ServerVerifiedSessionEmbeddings>();
// Recent frame-bundle hashes for replay detection across sessions
const recentFrameBundleHashes = new Map<string, number>();
const BUNDLE_REPLAY_WINDOW_MS = 30 * 60 * 1000;

const CHALLENGE_ACTION_POOL: ChallengeAction[] = [
  "turn_left",
  "turn_right",
  "blink_natural",
  "pitch_nod",
];

function getChallengeSigningSecret(): Buffer {
  const dedicated = process.env.CHALLENGE_HMAC_SECRET?.trim();
  if (dedicated && dedicated.length >= 32) {
    return Buffer.from(dedicated, "utf8");
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "CHALLENGE_HMAC_SECRET (>= 32 chars) must be explicitly configured in production.",
    );
  }
  const fallbackBase =
    process.env.JWT_SECRET?.trim() ||
    "dev-only-challenge-hmac-secret-change-before-production-0001";
  // HKDF domain separation so JWT_SECRET is never reused raw for PAD challenges
  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      Buffer.from(fallbackBase, "utf8"),
      Buffer.from("votex-pad-challenge-domain-v2", "utf8"),
      Buffer.from("challenge-hmac-key", "utf8"),
      32,
    ),
  );
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signChallenge(record: {
  id: string;
  verificationId: string;
  userId: string;
  electionId: string;
  nonce: string;
  actions: ChallengeAction[];
  issuedAt: string | Date;
  expiresAt: string | Date;
}): string {
  const issuedIso =
    record.issuedAt instanceof Date
      ? record.issuedAt.toISOString()
      : new Date(record.issuedAt).toISOString();
  const expiresIso =
    record.expiresAt instanceof Date
      ? record.expiresAt.toISOString()
      : new Date(record.expiresAt).toISOString();
  const payload = [
    record.id,
    record.verificationId,
    record.userId,
    record.electionId,
    record.nonce,
    record.actions.join(","),
    issuedIso,
    expiresIso,
  ].join("|");
  return crypto
    .createHmac("sha256", getChallengeSigningSecret())
    .update(payload)
    .digest("hex");
}

function generateRandomizedActions(count: number): ChallengeAction[] {
  const clamped = Math.max(2, Math.min(3, count));
  const pool = [...CHALLENGE_ACTION_POOL];
  const selected: ChallengeAction[] = [];

  // Cryptographically random Fisher-Yates draw
  while (selected.length < clamped && pool.length > 0) {
    const idx = crypto.randomInt(0, pool.length);
    selected.push(pool.splice(idx, 1)[0]);
  }

  // Guarantee sequence is never blink-only (Correction: do not accept blinking alone)
  const hasNonBlink = selected.some((a) => a !== "blink_natural");
  if (!hasNonBlink) {
    selected[selected.length - 1] = "turn_left";
  }
  return selected;
}

function pruneStaleCaches(): void {
  const now = Date.now();
  for (const [k, entry] of ephemeralServerEmbeddings.entries()) {
    if (entry.expiresAtMs <= now) ephemeralServerEmbeddings.delete(k);
  }
  for (const [hash, ts] of recentFrameBundleHashes.entries()) {
    if (now - ts > BUNDLE_REPLAY_WINDOW_MS) recentFrameBundleHashes.delete(hash);
  }
}

export class PadService {
  static resetEphemeralStateForTests(): void {
    ephemeralServerEmbeddings.clear();
    recentFrameBundleHashes.clear();
  }

  static getServerVerifiedEmbeddings(
    verificationId: string,
    userId: string,
    electionId: string,
  ): ServerVerifiedSessionEmbeddings | null {
    pruneStaleCaches();
    const entry = ephemeralServerEmbeddings.get(verificationId);
    if (!entry) return null;
    if (
      entry.userId !== userId ||
      entry.electionId !== electionId ||
      entry.expiresAtMs <= Date.now()
    ) {
      ephemeralServerEmbeddings.delete(verificationId);
      return null;
    }
    return entry;
  }

  static clearServerVerifiedEmbeddings(verificationId: string): void {
    ephemeralServerEmbeddings.delete(verificationId);
  }

  static clearServerVerifiedEmbeddingsForUser(userId: string): void {
    for (const [key, entry] of ephemeralServerEmbeddings.entries()) {
      if (entry.userId === userId) {
        ephemeralServerEmbeddings.delete(key);
      }
    }
  }

  /**
   * Issues a cryptographically signed, randomized, single-use active challenge
   * bound strictly to an existing Pending verificationId + userId + electionId.
   */
  static async issueChallenge(params: {
    userId: string;
    verificationId: string;
    electionId: string;
    securityLevel?: string;
    ttlSecondsOverride?: number;
  }) {
    const verification = Database.getFaceVerifications().find(
      (r: any) =>
        r.id === params.verificationId &&
        r.userId === params.userId &&
        r.electionId === params.electionId,
    ) as any;

    if (!verification) {
      throw Object.assign(
        new Error("Verification session not found for this user and election."),
        { status: 404, code: "SESSION_NOT_FOUND", retryable: false },
      );
    }

    if (verification.consumedAt || verification.verificationStatus === "Consumed") {
      throw Object.assign(
        new Error("Verification session has already been consumed."),
        { status: 409, code: "SESSION_ALREADY_CONSUMED", retryable: false },
      );
    }

    if (
      verification.verificationStatus === "Rejected" ||
      verification.verificationStatus === "Verified"
    ) {
      throw Object.assign(
        new Error("Verification session is already finalized. Start a new session."),
        { status: 409, code: "SESSION_NOT_ELIGIBLE_FOR_CHALLENGE", retryable: true },
      );
    }

    if (
      verification.expiresAt &&
      new Date(verification.expiresAt).getTime() <= Date.now()
    ) {
      throw Object.assign(new Error("Verification session has expired."), {
        status: 410,
        code: "SESSION_EXPIRED",
        retryable: true,
      });
    }

    const cal = ModelRegistryService.loadCalibration().pad;
    const levelKey = (params.securityLevel || "STANDARD").toUpperCase();
    const actionCount = Math.max(
      2,
      cal.actionsRequiredBySecurityLevel[levelKey] ?? 2,
    );

    // Supersede any existing active challenge for this (userId, electionId)
    await Database.supersedePendingChallenges(params.userId, params.electionId);

    const challengeId = `chl_${crypto.randomUUID()}`;
    const nonce = crypto.randomBytes(32).toString("hex");
    const issuedAt = new Date().toISOString();
    const ttlSeconds =
      typeof params.ttlSecondsOverride === "number"
        ? params.ttlSecondsOverride
        : cal.challengeTtlSeconds;
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    const actions = generateRandomizedActions(actionCount);

    const record: FaceChallengeRecord = {
      id: challengeId,
      verificationId: params.verificationId,
      userId: params.userId,
      electionId: params.electionId,
      nonce,
      actions,
      issuedAt,
      expiresAt,
      hmac: signChallenge({
        id: challengeId,
        verificationId: params.verificationId,
        userId: params.userId,
        electionId: params.electionId,
        nonce,
        actions,
        issuedAt,
        expiresAt,
      }),
      status: "Issued",
      consumedAt: null,
    };

    await Database.upsertFaceChallenge(record);

    return {
      challengeId: record.id,
      verificationId: record.verificationId,
      nonce: record.nonce,
      actions: record.actions,
      issuedAt: record.issuedAt,
      expiresAt: record.expiresAt,
      ttlSeconds: cal.challengeTtlSeconds,
      frameConstraints: {
        minFrames: 2,
        maxFrames: cal.maxFramesPerSubmission,
        maxFrameBytes: cal.maxFrameBytes,
        allowedMimeTypes: ["image/jpeg", "image/webp"],
        minDimensions: { width: cal.minFrameWidth, height: cal.minFrameHeight },
        maxDimensions: { width: cal.maxFrameWidth, height: cal.maxFrameHeight },
      },
    };
  }

  /**
   * Validates submitted raw challenge frames against server-held challenge state,
   * enforces server-side timing & atomic single-use consumption, detects frozen/replayed
   * frame bundles, and delegates authoritative PAD + embedding extraction to Zone 3.
   */
  static async verifyChallengeSubmission(params: {
    userId: string;
    verificationId: string;
    electionId: string;
    challengeId: string;
    nonce: string;
    frames: unknown;
    bypassMinDurationForTests?: boolean;
  }): Promise<{
    passed: boolean;
    challengeStatus: ChallengeStatus;
    padDecision: PadDecision;
    padModelVersion: string;
    spoofProbability: number | null;
    reasonCode: string;
    message: string;
    attackLimitations: string[];
  }> {
    pruneStaleCaches();
    const cal = ModelRegistryService.loadCalibration().pad;

    const existing = (await Database.getFaceChallengeById(
      params.challengeId,
    )) as FaceChallengeRecord | null;

    if (!existing) {
      throw Object.assign(new Error("Challenge not found."), {
        status: 404,
        code: "CHALLENGE_NOT_FOUND",
        retryable: false,
      });
    }

    if (
      existing.userId !== params.userId ||
      existing.electionId !== params.electionId ||
      existing.verificationId !== params.verificationId
    ) {
      throw Object.assign(
        new Error("Challenge does not belong to this voter session or election."),
        { status: 403, code: "CHALLENGE_OWNER_MISMATCH", retryable: false },
      );
    }

    // Validate underlying verification session is still open & unconsumed
    const underlyingSession = Database.getFaceVerifications().find(
      (r: any) =>
        r.id === params.verificationId &&
        r.userId === params.userId &&
        r.electionId === params.electionId,
    ) as any;
    if (
      !underlyingSession ||
      underlyingSession.consumedAt ||
      underlyingSession.verificationStatus === "Consumed" ||
      underlyingSession.verificationStatus === "Rejected" ||
      underlyingSession.verificationStatus === "Verified" ||
      (underlyingSession.expiresAt &&
        new Date(underlyingSession.expiresAt).getTime() <= Date.now())
    ) {
      throw Object.assign(
        new Error("Verification session is closed, expired, or already completed. Start a new session."),
        { status: 409, code: "SESSION_NOT_ELIGIBLE_FOR_CHALLENGE", retryable: true },
      );
    }

    // Constant-time nonce & HMAC check (compares UTF-8 byte lengths safely — never throws RangeError)
    const expectedHmac = signChallenge(existing);
    const hmacValid = timingSafeStringEqual(existing.hmac, expectedHmac);
    const nonceValid =
      typeof params.nonce === "string" &&
      /^[0-9a-f]{64}$/i.test(params.nonce) &&
      timingSafeStringEqual(params.nonce, existing.nonce);

    if (!hmacValid || !nonceValid) {
      throw Object.assign(new Error("Invalid or tampered challenge nonce."), {
        status: 403,
        code: "CHALLENGE_NONCE_INVALID",
        retryable: false,
      });
    }

    if (existing.status === "Consumed" || existing.consumedAt) {
      throw Object.assign(
        new Error("Challenge nonce has already been used (replay rejected)."),
        { status: 409, code: "CHALLENGE_REPLAYED", retryable: false },
      );
    }

    if (existing.status === "Superseded") {
      throw Object.assign(
        new Error("Challenge was superseded by a newer challenge."),
        { status: 409, code: "CHALLENGE_SUPERSEDED", retryable: true },
      );
    }

    const nowMs = Date.now();
    if (new Date(existing.expiresAt).getTime() <= nowMs) {
      throw Object.assign(
        new Error("Challenge has expired. Request a new challenge."),
        { status: 410, code: "CHALLENGE_EXPIRED", retryable: true },
      );
    }

    // Enforce server wall-clock minimum elapsed time (never trust client timestamps)
    const allowTestBypass =
      process.env.VITEST === "true" && params.bypassMinDurationForTests === true;
    const elapsedMs = nowMs - new Date(existing.issuedAt).getTime();
    if (!allowTestBypass && elapsedMs < cal.minChallengeDurationMs) {
      // Consume the challenge so an attacker cannot probe & reuse the same nonce
      await Database.consumeFaceChallengeAtomic(
        params.challengeId,
        params.userId,
        params.electionId,
        params.nonce,
      );
      throw Object.assign(
        new Error("Challenge completed faster than physically plausible."),
        { status: 422, code: "CHALLENGE_TOO_FAST", retryable: true },
      );
    }

    // Atomic one-time consumption BEFORE invoking Zone 3 so concurrent requests cannot race
    const consumed = await Database.consumeFaceChallengeAtomic(
      params.challengeId,
      params.userId,
      params.electionId,
      params.nonce,
    );
    if (!consumed) {
      throw Object.assign(
        new Error("Challenge has already been consumed or expired."),
        { status: 409, code: "CHALLENGE_REPLAYED", retryable: false },
      );
    }

    // Sanitize & decode all submitted frames (require at least 1 frame per challenge action, min 2)
    const bundle = await FrameSanitizerService.sanitizeFrameBundle(params.frames, {
      minFrames: Math.max(2, existing.actions.length),
    });

    // Reject frozen/identical frame injection across the sequence (canonical + raw pixel hashes)
    if (bundle.allFramesIdentical) {
      await this.recordPadOutcomeOnVerification(params.verificationId, {
        padDecision: "PRESENTATION_ATTACK_SUSPECTED",
        challengeStatus: "FAILED_PAD",
        reasonCode: "FROZEN_FRAME_INJECTION",
      });
      return {
        passed: false,
        challengeStatus: "FAILED_PAD",
        padDecision: "PRESENTATION_ATTACK_SUSPECTED",
        padModelVersion: "server-frame-integrity-v2",
        spoofProbability: null,
        reasonCode: "FROZEN_FRAME_INJECTION",
        message: "Identical static frames detected across challenge sequence.",
        attackLimitations: DOCUMENTED_PAD_ATTACK_LIMITATIONS,
      };
    }

    // Reject exact canonical OR pixel-level frame-bundle replay across sessions (shared DB + cache)
    const isReplayed =
      recentFrameBundleHashes.has(bundle.bundleSha256) ||
      recentFrameBundleHashes.has(bundle.pixelBundleSha256) ||
      (await Database.hasReplayHash(bundle.bundleSha256)) ||
      (await Database.hasReplayHash(bundle.pixelBundleSha256));
    if (isReplayed) {
      await this.recordPadOutcomeOnVerification(params.verificationId, {
        padDecision: "PRESENTATION_ATTACK_SUSPECTED",
        challengeStatus: "REPLAYED",
        reasonCode: "REPLAYED_FRAME_BUNDLE",
      });
      return {
        passed: false,
        challengeStatus: "REPLAYED",
        padDecision: "PRESENTATION_ATTACK_SUSPECTED",
        padModelVersion: "server-frame-integrity-v2",
        spoofProbability: null,
        reasonCode: "REPLAYED_FRAME_BUNDLE",
        message: "Submitted camera frames match a previously used verification bundle.",
        attackLimitations: DOCUMENTED_PAD_ATTACK_LIMITATIONS,
      };
    }
    recentFrameBundleHashes.set(bundle.bundleSha256, Date.now());
    recentFrameBundleHashes.set(bundle.pixelBundleSha256, Date.now());
    await Database.recordReplayHash(bundle.bundleSha256, BUNDLE_REPLAY_WINDOW_MS);
    await Database.recordReplayHash(bundle.pixelBundleSha256, BUNDLE_REPLAY_WINDOW_MS);

    // Reject completely blank/solid frames (virtual-camera black/white injection)
    if (bundle.frames.some((f) => f.stdDevLuminance < 2.0)) {
      await this.recordPadOutcomeOnVerification(params.verificationId, {
        padDecision: "INCONCLUSIVE",
        challengeStatus: "INCONCLUSIVE",
        reasonCode: "BLANK_OR_UNIFORM_FRAME",
      });
      return {
        passed: false,
        challengeStatus: "INCONCLUSIVE",
        padDecision: "INCONCLUSIVE",
        padModelVersion: "server-frame-integrity-v1",
        spoofProbability: null,
        reasonCode: "BLANK_OR_UNIFORM_FRAME",
        message:
          "One or more camera frames were blank or severely obstructed. Check your camera and retry, or request supervised fallback verification.",
        attackLimitations: DOCUMENTED_PAD_ATTACK_LIMITATIONS,
      };
    }

    // Delegate authoritative inspection to Zone 3 BiometricProvider
    const provider = getBiometricProvider();
    const inspection = await provider.inspectChallengeFrames({
      challengeId: existing.id,
      expectedActions: existing.actions,
      frames: bundle.frames,
    });

    // Enforce single-face across every challenge frame
    if (inspection.perFrameFaceCounts.some((c) => c > 1)) {
      await this.recordPadOutcomeOnVerification(params.verificationId, {
        padDecision: "INCONCLUSIVE",
        challengeStatus: "INCONCLUSIVE",
        reasonCode: "MULTIPLE_FACES_DETECTED",
        padModelVersion: inspection.padResult.padModelVersion,
      });
      return {
        passed: false,
        challengeStatus: "INCONCLUSIVE",
        padDecision: "INCONCLUSIVE",
        padModelVersion: inspection.padResult.padModelVersion,
        spoofProbability: inspection.padResult.spoofProbability,
        reasonCode: "MULTIPLE_FACES_DETECTED",
        message: "Multiple faces were detected. Ensure only one person is visible.",
        attackLimitations: inspection.padResult.attackLimitations,
      };
    }

    if (inspection.perFrameFaceCounts.some((c) => c === 0) || !inspection.qualityPassed) {
      await this.recordPadOutcomeOnVerification(params.verificationId, {
        padDecision: "INCONCLUSIVE",
        challengeStatus: "INCONCLUSIVE",
        reasonCode: inspection.qualityReason || "INSUFFICIENT_CAPTURE_QUALITY",
        padModelVersion: inspection.padResult.padModelVersion,
      });
      return {
        passed: false,
        challengeStatus: "INCONCLUSIVE",
        padDecision: "INCONCLUSIVE",
        padModelVersion: inspection.padResult.padModelVersion,
        spoofProbability: inspection.padResult.spoofProbability,
        reasonCode: inspection.qualityReason || "INSUFFICIENT_CAPTURE_QUALITY",
        message:
          "Capture quality was inconclusive. Improve lighting and framing to retry, or request supervised fallback verification.",
        attackLimitations: inspection.padResult.attackLimitations,
      };
    }

    if (!inspection.poseSequenceVerified) {
      await this.recordPadOutcomeOnVerification(params.verificationId, {
        padDecision: inspection.padResult.decision === "PRESENTATION_ATTACK_SUSPECTED"
          ? "PRESENTATION_ATTACK_SUSPECTED"
          : "INCONCLUSIVE",
        challengeStatus: "FAILED_ACTION",
        reasonCode: "CHALLENGE_SEQUENCE_NOT_MET",
        padModelVersion: inspection.padResult.padModelVersion,
      });
      return {
        passed: false,
        challengeStatus: "FAILED_ACTION",
        padDecision:
          inspection.padResult.decision === "PRESENTATION_ATTACK_SUSPECTED"
            ? "PRESENTATION_ATTACK_SUSPECTED"
            : "INCONCLUSIVE",
        padModelVersion: inspection.padResult.padModelVersion,
        spoofProbability: inspection.padResult.spoofProbability,
        reasonCode: "CHALLENGE_SEQUENCE_NOT_MET",
        message: "Requested challenge movements were not completed in order. Please retry.",
        attackLimitations: inspection.padResult.attackLimitations,
      };
    }

    // Enforce server-side spoofProbability calibration guard even if provider claims LIVE_CONFIRMED
    const spoofProb = inspection.padResult.spoofProbability;
    let effectivePadDecision: PadDecision = inspection.padResult.decision;
    let effectiveReasonCode = inspection.padResult.reasonCode;
    if (typeof spoofProb === "number" && Number.isFinite(spoofProb)) {
      const [inconcLow, inconcHigh] = cal.inconclusiveBand;
      if (spoofProb > Math.max(cal.maxSpoofProbability, inconcHigh)) {
        effectivePadDecision = "PRESENTATION_ATTACK_SUSPECTED";
        effectiveReasonCode = "SPOOF_PROBABILITY_EXCEEDED";
      } else if (
        effectivePadDecision === "LIVE_CONFIRMED" &&
        spoofProb >= inconcLow
      ) {
        effectivePadDecision = "INCONCLUSIVE";
        effectiveReasonCode = "SPOOF_PROBABILITY_INCONCLUSIVE_BAND";
      }
    }

    // Reject empty perFrameFaceCounts or face count mismatch (fail-closed)
    if (
      !Array.isArray(inspection.perFrameFaceCounts) ||
      inspection.perFrameFaceCounts.length !== bundle.frames.length
    ) {
      await this.recordPadOutcomeOnVerification(params.verificationId, {
        padDecision: "INCONCLUSIVE",
        challengeStatus: "INCONCLUSIVE",
        reasonCode: "PROVIDER_FACE_COUNT_MISMATCH",
        padModelVersion: inspection.padResult.padModelVersion,
      });
      return {
        passed: false,
        challengeStatus: "INCONCLUSIVE",
        padDecision: "INCONCLUSIVE",
        padModelVersion: inspection.padResult.padModelVersion,
        spoofProbability: spoofProb,
        reasonCode: "PROVIDER_FACE_COUNT_MISMATCH",
        message: "Biometric provider returned inconsistent frame face counts.",
        attackLimitations: inspection.padResult.attackLimitations,
      };
    }

    if (effectivePadDecision !== "LIVE_CONFIRMED") {
      const challengeStatus: ChallengeStatus =
        effectivePadDecision === "PRESENTATION_ATTACK_SUSPECTED"
          ? "FAILED_PAD"
          : "INCONCLUSIVE";
      await this.recordPadOutcomeOnVerification(params.verificationId, {
        padDecision: effectivePadDecision,
        challengeStatus,
        reasonCode: effectiveReasonCode,
        padModelVersion: inspection.padResult.padModelVersion,
        spoofProbability: spoofProb,
      });
      return {
        passed: false,
        challengeStatus,
        padDecision: effectivePadDecision,
        padModelVersion: inspection.padResult.padModelVersion,
        spoofProbability: spoofProb,
        reasonCode: effectiveReasonCode,
        message:
          effectivePadDecision === "PRESENTATION_ATTACK_SUSPECTED"
            ? "Presentation attack suspected. Verification blocked."
            : "Liveness check was inconclusive. Please retry or request supervised fallback verification.",
        attackLimitations: inspection.padResult.attackLimitations,
      };
    }

    if (!inspection.embeddings || inspection.embeddings.length === 0) {
      await this.recordPadOutcomeOnVerification(params.verificationId, {
        padDecision: "INCONCLUSIVE",
        challengeStatus: "INCONCLUSIVE",
        reasonCode: "NO_SERVER_EMBEDDING_EXTRACTED",
        padModelVersion: inspection.padResult.padModelVersion,
      });
      return {
        passed: false,
        challengeStatus: "INCONCLUSIVE",
        padDecision: "INCONCLUSIVE",
        padModelVersion: inspection.padResult.padModelVersion,
        spoofProbability: inspection.padResult.spoofProbability,
        reasonCode: "NO_SERVER_EMBEDDING_EXTRACTED",
        message: "Server could not extract a usable face embedding from the capture.",
        attackLimitations: inspection.padResult.attackLimitations,
      };
    }

    // Store server-extracted embeddings strictly in ephemeral server memory (never in DB)
    ephemeralServerEmbeddings.set(params.verificationId, {
      verificationId: params.verificationId,
      challengeId: existing.id,
      userId: params.userId,
      electionId: params.electionId,
      recognitionModelId: inspection.recognitionModelId,
      recognitionModelVersion: inspection.recognitionModelVersion,
      embeddingDim: inspection.embeddingDim,
      metric: inspection.metric,
      embeddings: inspection.embeddings,
      padDecision: "LIVE_CONFIRMED",
      padModelVersion: inspection.padResult.padModelVersion,
      spoofProbability: inspection.padResult.spoofProbability,
      challengeStatus: "PASSED",
      detectionConfidence: inspection.detectionConfidence,
      expiresAtMs: Date.now() + 5 * 60 * 1000,
    });

    await this.recordPadOutcomeOnVerification(params.verificationId, {
      padDecision: "LIVE_CONFIRMED",
      challengeStatus: "PASSED",
      challengeId: existing.id,
      reasonCode: "PAD_AND_CHALLENGE_PASSED",
      padModelVersion: inspection.padResult.padModelVersion,
      spoofProbability: inspection.padResult.spoofProbability,
      detectionConfidence: inspection.detectionConfidence,
      assuranceMode: inspection.authoritative
        ? "server_authoritative"
        : "browser_non_authoritative",
    });

    await CacheService.delete(`face_verify:${params.userId}:${params.electionId}`);

    return {
      passed: true,
      challengeStatus: "PASSED",
      padDecision: "LIVE_CONFIRMED",
      padModelVersion: inspection.padResult.padModelVersion,
      spoofProbability: inspection.padResult.spoofProbability,
      reasonCode: "PAD_AND_CHALLENGE_PASSED",
      message: "Server-side challenge and PAD checks passed.",
      attackLimitations: inspection.padResult.attackLimitations,
    };
  }

  private static async recordPadOutcomeOnVerification(
    verificationId: string,
    updates: Record<string, unknown>,
  ) {
    const existing = Database.getFaceVerifications().find(
      (r: any) => r.id === verificationId,
    ) as any;
    if (!existing) return;
    await Database.upsertFaceVerification({
      ...existing,
      ...updates,
      updatedAt: new Date().toISOString(),
    });
  }
}
