import crypto from "crypto";
import { Database, User } from "../src/db/dbService.js";
import { toDate } from "../utils/dateUtils.js";
import { CacheService } from "./cache.service.js";
import { BiometricVaultService } from "./biometricVault.service.js";
import { ModelRegistryService } from "./modelRegistry.service.js";
import { PadService } from "./pad.service.js";
import { getBiometricProvider } from "./biometricProvider.service.js";
import {
  aggregateEmbeddings,
  compareEmbeddings,
  computeEuclideanDistance,
  validateEmbeddingVector,
} from "./embeddingAggregator.js";
import type {
  MatchFaceInput,
  VerifyFaceLivenessInput,
} from "../validators/faceVerification.validator.js";
import { VerificationRequirements } from "../middleware/verifyFace.js";

const DEFAULT_FACE_MATCH_THRESHOLD = 0.60;
const VERIFICATION_TTL_MS = 10 * 60 * 1000;

export type FaceVerificationDecision = {
  verificationId: string;
  verificationResult: "Passed" | "Failed";
  verificationStatus: "Verified" | "Rejected";
  similarityScore: number;
  threshold: number;
  distance?: number;
  matched?: boolean;
  errorCode?: string;
  message: string;
  expiresAt?: string;
};

type RequestContext = {
  ipAddress: string;
  userAgent: string;
  deviceFingerprint?: string;
};

const nowIso = () => new Date().toISOString();
const createId = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;

function getThreshold(securityLevel: string = "STANDARD") {
  const spec = ModelRegistryService.getActiveRecognitionSpec();
  return ModelRegistryService.getMatchThresholdForLevel(securityLevel, spec.metric)
    .threshold;
}

function normalizeImageForHash(image: string) {
  return image.replace(/^data:image\/[a-zA-Z]+;base64,/, "");
}

function sha256(value: string) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function normalizeFaceDescriptor(
  template: unknown,
  expectedDim: number = 128,
): number[] | null {
  if (!template) return null;
  let arr: unknown = template;
  if (typeof template === "string") {
    try {
      arr = JSON.parse(template);
    } catch {
      return null;
    }
  } else if (!Array.isArray(template) && typeof template === "object") {
    arr = Array.from(template as any);
  }
  return validateEmbeddingVector(arr, expectedDim);
}

export function euclideanDistance(a: number[], b: number[]): number {
  return computeEuclideanDistance(a, b);
}

export function calculateMatchScore(
  distance: number,
  threshold: number = DEFAULT_FACE_MATCH_THRESHOLD,
): number {
  const score = 100 - (distance / Math.max(threshold, 1e-4)) * 40;
  return Math.max(0, Math.min(100, Number(score.toFixed(2))));
}

function getLatestRegisteredFaceTemplate(user: User): number[] | null {
  const userEmbedding = (user as any).faceEmbedding || user.faceTemplate;
  const userNorm = normalizeFaceDescriptor(userEmbedding);
  if (userNorm) return userNorm;

  const verifications = Database.getFaceVerifications() as any[];
  const latestVerified = verifications
    .filter(
      (record) =>
        record.userId === user.id &&
        (record.verificationStatus === "Verified" ||
          record.verificationStatus === "verified" ||
          record.verificationResult === "Passed") &&
        normalizeFaceDescriptor(record.faceTemplate) !== null,
    )
    .sort(
      (a, b) =>
        new Date(b.verificationTimestamp || b.verificationTime || 0).getTime() -
        new Date(a.verificationTimestamp || a.verificationTime || 0).getTime(),
    )[0];

  if (latestVerified?.faceTemplate) {
    return normalizeFaceDescriptor(latestVerified.faceTemplate);
  }

  return null;
}

async function createAuditLog(
  user: User,
  action: string,
  context: RequestContext,
) {
  return await Database.addAuditLog(
    user.id,
    user.email,
    action,
    context.ipAddress,
    context.userAgent,
  );
}

function getRecord(verificationId: string, userId: string) {
  const verifications = Database.getFaceVerifications() as any[];
  const record = verifications.find(
    (entry) => entry.id === verificationId && entry.userId === userId,
  );
  return { record, verifications };
}

function livenessPassed(input: VerifyFaceLivenessInput) {
  const checks = input.livenessChecks || {};
  const quality = input.quality || {};

  const faceDetected = Boolean(checks.faceDetected);
  const faceCentered = Boolean(checks.faceCentered);
  const eyeCheck = Boolean(checks.leftEye && checks.rightEye);
  const activeBlink = Boolean(checks.blinkDetected);
  const returnedToCenter = Boolean(checks.returnedToCenter);

  const qualityScore = typeof quality.qualityScore === "number" ? quality.qualityScore : 0;

  return faceDetected && faceCentered && eyeCheck && activeBlink && returnedToCenter && qualityScore >= 60;
}

export class FaceVerificationService {
  static async start(user: User, electionId: string, context: RequestContext) {
    const auditLog = await createAuditLog(
      user,
      `Camera opened for live face verification in election "${electionId}"`,
      context,
    );

    const record = {
      id: createId("face_live"),
      userId: user.id,
      electionId,
      faceImage: "",
      verificationStatus: "Pending",
      verificationResult: "Pending",
      verificationMethod: "webcam-liveness-facemesh",
      verificationTimestamp: nowIso(),
      verificationTime: nowIso(),
      auditLogId: auditLog?.id ?? null,
      capturedImagePath: null,
      deviceInformation: context.userAgent.substring(0, 180),
      deviceFingerprint: context.deviceFingerprint || null,
      ipAddress: context.ipAddress,
      livenessChecks: {},
      quality: {},
      expiresAt: new Date(Date.now() + VERIFICATION_TTL_MS).toISOString(),
      consumedAt: null,
    };

    await Database.upsertFaceVerification(record);

    return {
      verificationId: record.id,
      status: record.verificationStatus,
      threshold: getThreshold(),
    };
  }

  static async verifyLiveness(
    user: User,
    input: VerifyFaceLivenessInput,
    context: RequestContext,
  ) {
    const { record } = getRecord(input.verificationId, user.id);
    if (!record || record.electionId !== input.electionId) {
      throw Object.assign(
        new Error("Verification session was not found. Call /api/face/start first."),
        { status: 404, code: "SESSION_NOT_FOUND", retryable: false },
      );
    }

    if (record.consumedAt || record.verificationStatus === "Consumed") {
      throw Object.assign(
        new Error("Verification session has already been consumed."),
        { status: 409, code: "SESSION_ALREADY_CONSUMED", retryable: false },
      );
    }

    // Never allow client UX /verify telemetry to downgrade a finalized or server-authoritative session
    if (
      record.verificationStatus === "Verified" ||
      record.verificationStatus === "Rejected" ||
      record.assuranceMode === "server_authoritative"
    ) {
      throw Object.assign(
        new Error("Verification session cannot be modified by browser telemetry."),
        { status: 409, code: "SESSION_ALREADY_FINALIZED", retryable: false },
      );
    }

    if (record.expiresAt && new Date(record.expiresAt).getTime() <= Date.now()) {
      throw Object.assign(new Error("Verification session has expired."), {
        status: 410,
        code: "SESSION_EXPIRED",
        retryable: true,
      });
    }

    const passed = livenessPassed(input);
    record.electionId = input.electionId;
    record.livenessChecks = input.livenessChecks;
    record.quality = input.quality;
    record.verificationTimestamp = nowIso();
    record.verificationTime = nowIso();
    record.verificationStatus = passed ? "Pending" : "Rejected";
    record.verificationResult = passed ? "Liveness Passed" : "Failed";
    record.assuranceMode = "browser_non_authoritative";

    const auditLog = await createAuditLog(
      user,
      passed
        ? `Client UX liveness telemetry recorded for election "${input.electionId}"`
        : `Client UX liveness rejected for election "${input.electionId}"`,
      context,
    );
    record.auditLogId = auditLog?.id ?? null;

    await Database.upsertFaceVerification(record);

    return {
      passed,
      assuranceMode: "browser_non_authoritative",
      message: passed
        ? "Client capture telemetry recorded. Proceed to server challenge/matching."
        : "The live check was not strong enough. Please retry in better lighting and follow the prompts.",
    };
  }

  static async match(
    user: User,
    input: MatchFaceInput,
    context: RequestContext,
  ): Promise<FaceVerificationDecision> {
    const { record } = getRecord(input.verificationId, user.id);
    if (!record || record.electionId !== input.electionId) {
      throw Object.assign(
        new Error("Verification session was not found. Call /api/face/start first."),
        { status: 404, code: "SESSION_NOT_FOUND", retryable: false },
      );
    }

    if (record.consumedAt || record.verificationStatus === "Consumed") {
      throw Object.assign(
        new Error("Verification session has already been consumed."),
        { status: 409, code: "SESSION_ALREADY_CONSUMED", retryable: false },
      );
    }

    if (
      record.verificationStatus === "Rejected" ||
      record.verificationStatus === "Verified"
    ) {
      throw Object.assign(
        new Error("Verification session is already finalized. Start a new session."),
        { status: 409, code: "SESSION_ALREADY_FINALIZED", retryable: true },
      );
    }

    if (record.expiresAt && new Date(record.expiresAt).getTime() <= Date.now()) {
      throw Object.assign(new Error("Verification session has expired."), {
        status: 410,
        code: "SESSION_EXPIRED",
        retryable: true,
      });
    }

    // Step 1: Determine assurance mode & active recognition spec
    const election = Database.getElections().find((e) => e.id === input.electionId);
    const securityLevel = election?.securityLevel || "STANDARD";
    const provider = getBiometricProvider();
    const isHighAssurance =
      securityLevel === "HIGH" ||
      securityLevel === "CRITICAL" ||
      provider.isAuthoritative ||
      process.env.ALLOW_BROWSER_ONLY_BIOMETRICS === "false" ||
      (process.env.NODE_ENV === "production" &&
        process.env.ALLOW_BROWSER_ONLY_BIOMETRICS !== "true");

    const calibration = ModelRegistryService.loadCalibration();
    if (
      isHighAssurance &&
      process.env.NODE_ENV === "production" &&
      calibration.calibrationStatus !== "calibrated_verified" &&
      process.env.ALLOW_UNCALIBRATED_BIOMETRICS_IN_PROD !== "true"
    ) {
      throw Object.assign(
        new Error(
          "Biometric thresholds are uncalibrated_hypothesis and blocked in High-Assurance production. Complete offline calibration via `npm run eval:biometrics` first.",
        ),
        { status: 503, code: "UNCALIBRATED_THRESHOLDS_BLOCKED", retryable: false },
      );
    }

    const defaultActiveModel = ModelRegistryService.getActiveRecognitionSpec();
    const serverSession = PadService.getServerVerifiedEmbeddings(
      record.id,
      user.id,
      input.electionId,
    );

    if (isHighAssurance) {
      const challengeMatches =
        !input.challengeId ||
        (serverSession && input.challengeId === serverSession.challengeId);
      if (
        !serverSession ||
        !challengeMatches ||
        serverSession.padDecision !== "LIVE_CONFIRMED" ||
        serverSession.challengeStatus !== "PASSED"
      ) {
        const hasClientEmbedding = Array.isArray(input.faceTemplate);
        const errorCode = !challengeMatches
          ? "CHALLENGE_ID_MISMATCH"
          : hasClientEmbedding
            ? "CLIENT_EMBEDDING_NOT_ACCEPTED"
            : "PAD_REQUIRED";
        record.verificationStatus = "Rejected";
        record.verificationResult = "Failed";
        record.similarityScore = 0;
        record.expiresAt = new Date(0).toISOString();
        record.failureReason = !challengeMatches
          ? "Provided challengeId does not match the server-verified PAD challenge."
          : hasClientEmbedding
            ? "Browser-computed embeddings are rejected in High-Assurance Mode; complete server-side /api/face/challenge/verify."
            : "Server-authoritative PAD and randomized challenge verification required before matching.";
        await Database.upsertFaceVerification(record);
        await Database.recordVerificationAttempt(user.id, input.electionId, false);
        return {
          verificationId: record.id,
          verificationResult: "Failed",
          verificationStatus: "Rejected",
          similarityScore: 0,
          threshold: ModelRegistryService.getMatchThresholdForLevel(
            securityLevel,
            defaultActiveModel.metric,
          ).threshold,
          errorCode,
          message: record.failureReason,
        };
      }
    } else if (!serverSession && (!input.livenessChecks || !livenessPassed(input as any))) {
      record.verificationStatus = "Rejected";
      record.verificationResult = "Failed";
      record.similarityScore = 0;
      record.expiresAt = new Date(0).toISOString();
      record.failureReason = "Liveness checks did not pass.";
      await createAuditLog(
        user,
        `Verification failed for election "${input.electionId}": liveness rejected`,
        context,
      );
      await Database.upsertFaceVerification(record);
      await Database.recordVerificationAttempt(user.id, input.electionId, false);
      return {
        verificationId: record.id,
        verificationResult: "Failed",
        verificationStatus: "Rejected",
        similarityScore: 0,
        threshold: getThreshold(securityLevel),
        errorCode: "LIVENESS_FAILED",
        message: "Liveness verification failed. Voting remains locked.",
      };
    }

    const activeModel = serverSession
      ? {
          modelId: serverSession.recognitionModelId,
          modelVersion: serverSession.recognitionModelVersion,
          embeddingDim: serverSession.embeddingDim,
          metric: serverSession.metric,
          normalizeBeforeCompare: serverSession.metric === "cosine",
        }
      : defaultActiveModel;

    const thresholdSpec = ModelRegistryService.getMatchThresholdForLevel(
      securityLevel,
      activeModel.metric,
    );

    // Retrieve registered template (STRICT vault enforcement: never fall back to legacy plaintext in strict mode!)
    const vaultMode = BiometricVaultService.getVaultMode();
    const enrolledRecord = await BiometricVaultService.loadEnrolledTemplate(user);
    const registeredVector =
      enrolledRecord?.vector ||
      (vaultMode === "strict" ? null : getLatestRegisteredFaceTemplate(user));
    const enrolledModelVersion =
      enrolledRecord?.modelVersion || defaultActiveModel.modelVersion;
    const enrolledMetric = enrolledRecord?.metric || defaultActiveModel.metric;

    let liveVector: number[] | null = null;
    if (serverSession) {
      const aggregated = aggregateEmbeddings(serverSession.embeddings, {
        strategy: calibration.matching.aggregationStrategy,
        metric: activeModel.metric,
        normalizeBeforeCompare: activeModel.normalizeBeforeCompare,
      });
      liveVector = normalizeFaceDescriptor(
        aggregated.vector,
        activeModel.embeddingDim,
      );
      PadService.clearServerVerifiedEmbeddings(record.id);
    } else {
      liveVector = normalizeFaceDescriptor(
        input.faceTemplate,
        activeModel.embeddingDim,
      );
    }

    // Fail closed if enrolled template belongs to a different incompatible model version or metric
    if (
      registeredVector &&
      (enrolledModelVersion !== activeModel.modelVersion ||
        enrolledMetric !== activeModel.metric)
    ) {
      record.verificationStatus = "Rejected";
      record.verificationResult = "Failed";
      record.similarityScore = 0;
      record.expiresAt = new Date(0).toISOString();
      record.failureReason = `Model/metric mismatch: enrolled=${enrolledModelVersion}/${enrolledMetric}, active=${activeModel.modelVersion}/${activeModel.metric}`;
      await Database.upsertFaceVerification(record);
      await Database.recordVerificationAttempt(user.id, input.electionId, false);
      return {
        verificationId: record.id,
        verificationResult: "Failed",
        verificationStatus: "Rejected",
        similarityScore: 0,
        threshold: thresholdSpec.threshold,
        errorCode: "MODEL_VERSION_MISMATCH_REENROLL_REQUIRED",
        message:
          "Your enrolled biometric template was created with an older model or metric version. Please re-enroll or request supervised fallback verification.",
      };
    }

    if (process.env.NODE_ENV === "development") {
      console.log("[FACE DEBUG][MATCH_PRECHECK]", {
        templateValid: Boolean(registeredVector),
        descriptorValid: Boolean(liveVector),
        modelVersion: activeModel.modelVersion,
        assuranceMode: serverSession ? "server_authoritative" : "browser_non_authoritative",
      });
    }

    if (!registeredVector) {
      record.verificationStatus = "Rejected";
      record.verificationResult = "Failed";
      record.similarityScore = 0;
      record.expiresAt = null;
      record.failureReason = "No registered biometric template is available for this voter.";
      await Database.upsertFaceVerification(record);
      return {
        verificationId: record.id,
        verificationResult: "Failed",
        verificationStatus: "Rejected",
        similarityScore: 0,
        threshold: thresholdSpec.threshold,
        errorCode: "NO_REGISTERED_TEMPLATE",
        message: "No registered biometric template is available for this voter profile. Please complete face enrollment first.",
      };
    }

    if (!liveVector) {
      record.verificationStatus = "Rejected";
      record.verificationResult = "Failed";
      record.similarityScore = 0;
      record.expiresAt = null;
      record.failureReason = "Invalid live camera face descriptor.";
      await Database.upsertFaceVerification(record);
      return {
        verificationId: record.id,
        verificationResult: "Failed",
        verificationStatus: "Rejected",
        similarityScore: 0,
        threshold: thresholdSpec.threshold,
        errorCode: "INVALID_LIVE_DESCRIPTOR",
        message: "Could not extract a valid facial descriptor from the live capture. Please position your face clearly in front of the camera.",
      };
    }

    const comparison = compareEmbeddings(liveVector, registeredVector, {
      metric: activeModel.metric,
      threshold: thresholdSpec.threshold,
      normalizeBeforeCompare: activeModel.normalizeBeforeCompare,
    });
    const matched = comparison.matched;
    const distance = comparison.rawScore;
    const similarityScoreRatio = comparison.normalizedSimilarity;
    const assuranceMode = serverSession
      ? "server_authoritative"
      : "browser_non_authoritative";

    const auditLog = await createAuditLog(
      user,
      matched
        ? `Verification passed (${assuranceMode}) for election "${input.electionId}"`
        : `Verification failed (${assuranceMode}) for election "${input.electionId}"`,
      context,
    );

    record.electionId = input.electionId;
    record.faceImage = "";
    delete record.faceTemplate;
    if (input.capturedImage) {
      record.capturedImageHash = sha256(
        normalizeImageForHash(input.capturedImage),
      );
    }
    record.capturedImagePath = null;
    record.verificationStatus = matched ? "Verified" : "Rejected";
    record.verificationResult = matched ? "Passed" : "Failed";
    record.assuranceMode = assuranceMode;
    record.similarityScore = similarityScoreRatio;
    record.matchScore = similarityScoreRatio;
    record.rawMatchMetricValue = comparison.rawScore;
    record.matchMetric = comparison.metric;
    record.modelVersion = activeModel.modelVersion;
    record.calibrationVersion = thresholdSpec.calibrationVersion;
    record.calibrationStatus = thresholdSpec.calibrationStatus;
    if (serverSession) {
      record.padDecision = serverSession.padDecision;
      record.padModelVersion = serverSession.padModelVersion;
      record.spoofProbability = serverSession.spoofProbability;
      record.challengeStatus = serverSession.challengeStatus;
      record.detectionConfidence = serverSession.detectionConfidence;
      record.livenessScore = 100;
    } else {
      record.livenessScore = Number(input.quality?.livenessScore ?? 0);
    }
    record.threshold = thresholdSpec.threshold;
    record.verificationMethod = `${assuranceMode}:${activeModel.modelVersion}:${activeModel.metric}`;
    record.verificationTimestamp = nowIso();
    record.verificationTime = nowIso();
    record.verifiedAt = matched ? nowIso() : null;
    record.auditLogId = auditLog?.id ?? null;
    record.expiresAt = matched
      ? new Date(Date.now() + VERIFICATION_TTL_MS).toISOString()
      : null;

    await Database.upsertFaceVerification(record);

    return {
      verificationId: record.id,
      verificationResult: matched ? "Passed" : "Failed",
      verificationStatus: matched ? "Verified" : "Rejected",
      similarityScore: similarityScoreRatio,
      threshold: thresholdSpec.threshold,
      distance: Number(distance.toFixed(4)),
      matched,
      expiresAt: record.expiresAt || undefined,
      errorCode: matched ? undefined : "BIOMETRIC_MISMATCH",
      message: matched
        ? "Verification successful. You may continue to cast your vote."
        : "Live face did not match the registered voter template.",
    };
  }

  static getStatus(user: User, electionId?: string) {
    const verifications = Database.getFaceVerifications() as any[];
    const latest = verifications
      .filter(
        (record) =>
          record.userId === user.id &&
          (!electionId || record.electionId === electionId),
      )
      .sort(
        (a, b) =>
          new Date(
            b.verificationTimestamp || b.verificationTime || 0,
          ).getTime() -
          new Date(
            a.verificationTimestamp || a.verificationTime || 0,
          ).getTime(),
      )[0];

    if (!latest) {
      return { verified: false, status: "Not Started" };
    }

    const verified =
      latest.verificationResult === "Passed" &&
      latest.verificationStatus === "Verified" &&
      !latest.consumedAt &&
      latest.expiresAt &&
      new Date(latest.expiresAt).getTime() > Date.now();

    return {
      verified,
      verificationId: latest.id,
      status: latest.verificationStatus,
      result: latest.verificationResult,
      similarityScore: latest.similarityScore || 0,
      threshold: latest.threshold || getThreshold(),
      expiresAt: latest.expiresAt || null,
    };
  }

  static findUsableVerification(
    userId: string,
    electionId: string,
    verificationId?: string,
    requirements?: VerificationRequirements,
  ) {
    const verifications = Database.getFaceVerifications() as any[];
    return verifications.find((record) => {
      if (record.userId !== userId) return false;
      if (record.electionId !== electionId) return false;
      if (verificationId && record.id !== verificationId) return false;
      if (record.verificationStatus !== "Verified" || record.verificationResult !== "Passed") return false;
      if (record.consumedAt) return false;
      const expiresDate = toDate(record.expiresAt);
      if (!expiresDate || expiresDate.getTime() <= Date.now()) return false;
      if (requirements) {
        const verifiedAt = toDate(record.verifiedAt || record.verificationTimestamp || record.verificationTime);
        if (verifiedAt && requirements.maxVerificationAge && Date.now() - verifiedAt.getTime() > requirements.maxVerificationAge) {
          return false;
        }
        const rawScore = Number(record.matchScore ?? record.similarityScore ?? 0);
        const normalizedMatch = rawScore > 1 ? rawScore / 100 : rawScore;
        if (normalizedMatch < requirements.minimumMatchScore) {
          return false;
        }
        if (requirements.requireLiveness) {
          const hasServerPad = record.padDecision === "LIVE_CONFIRMED";
          const rawLive = Number(record.livenessScore ?? record.quality?.livenessScore ?? 0);
          const normalizedLive = rawLive > 1 ? rawLive / 100 : rawLive;
          if (!hasServerPad && normalizedLive < requirements.minimumLivenessScore) {
            return false;
          }
        }
        if (requirements.requireChallengeResponse) {
          if (
            record.challengeStatus !== "PASSED" ||
            record.padDecision !== "LIVE_CONFIRMED"
          ) {
            return false;
          }
        }
        if (requirements.requireServerAuthoritative) {
          if (record.assuranceMode !== "server_authoritative") {
            return false;
          }
        }
      }
      return true;
    });
  }

  static async consumeAtomic(
    verificationId: string,
    userId?: string,
    electionId?: string,
  ) {
    const consumed = await Database.consumeFaceVerificationAtomic(
      verificationId,
      userId,
      electionId,
    );
    if (consumed?.userId && consumed?.electionId) {
      await CacheService.delete(`face_verify:${consumed.userId}:${consumed.electionId}`);
    }
    return consumed;
  }

  static consume(verificationId: string) {
    void FaceVerificationService.consumeAtomic(verificationId);
  }

  static async getActiveSession(userId: string, electionId?: string) {
    const verifications = (await Database.getFaceVerifications()) as any[];
    return (
      verifications.find(
        (r) =>
          r.userId === userId &&
          (!electionId || r.electionId === electionId) &&
          r.verificationStatus === "Pending",
      ) || null
    );
  }

  static async getHistory(userId: string) {
    const verifications = (await Database.getFaceVerifications()) as any[];
    return verifications.filter((r) => r.userId === userId);
  }

  static async compareFaces(
    _user: User,
    _faceImage: string,
    _documentImage: string,
  ): Promise<Record<string, unknown>> {
    throw Object.assign(
      new Error("Server-side face-to-document comparison is not configured."),
      { status: 501, code: "COMPARE_NOT_CONFIGURED", retryable: false },
    );
  }

  static async getTemplate(userId: string) {
    const user = await Database.getUserById(userId);
    if (!user) return null;
    const vaulted = await BiometricVaultService.loadEnrolledTemplate(user);
    if (vaulted?.vector) return vaulted.vector;
    if (BiometricVaultService.getVaultMode() === "strict") {
      return null;
    }
    return getLatestRegisteredFaceTemplate(user);
  }

  static async updateTemplate(userId: string, faceTemplate: number[]) {
    const user = await Database.getUserById(userId);
    if (!user) return false;
    await BiometricVaultService.storeEnrolledTemplate({
      userId,
      vector: faceTemplate,
    });
    // Scrub legacy plaintext copies on vault update
    await Database.updateUser(userId, {
      faceTemplate: [],
      faceEmbedding: [],
      encryptedFaceTemplate: null,
      faceTemplateUpdatedAt: nowIso(),
    } as any);
    return true;
  }

  static async deleteFaceData(userId: string) {
    const user = await Database.getUserById(userId);
    if (!user) return false;
    PadService.clearServerVerifiedEmbeddingsForUser(userId);
    const deleted = await Database.deleteBiometricDataForUser(userId);
    // Revoke verified/approved status upon biometric erasure so attacker cannot
    // self-enroll a replacement template without administrative re-verification
    if (deleted) {
      await Database.updateUser(userId, {
        isVerified: false,
        isApproved: false,
        accountStatus: "Pending Verification",
      } as any);
    }
    return deleted;
  }

  static async batchVerify(items: any[]) {
    return items.map((item) => {
      const usable = FaceVerificationService.findUsableVerification(
        item.userId,
        item.electionId,
      );
      return {
        userId: item.userId,
        passed: Boolean(usable),
        similarityScore: usable?.similarityScore ?? 0,
      };
    });
  }

  static async getStats() {
    const verifications = (await Database.getFaceVerifications()) as any[];
    return {
      total: verifications.length,
      passed: verifications.filter(
        (r) =>
          r.verificationResult === "Passed" ||
          r.verificationStatus === "Verified",
      ).length,
      failed: verifications.filter(
        (r) =>
          r.verificationResult === "Failed" ||
          r.verificationStatus === "Rejected",
      ).length,
    };
  }

  static async getLastVerification(userId: string, electionId?: string) {
    const verifications = (await Database.getFaceVerifications()) as any[];
    return (
      verifications
        .filter(
          (r) =>
            r.userId === userId && (!electionId || r.electionId === electionId),
        )
        .sort(
          (a, b) =>
            new Date(b.verificationTimestamp || 0).getTime() -
            new Date(a.verificationTimestamp || 0).getTime(),
        )[0] || null
    );
  }
}
