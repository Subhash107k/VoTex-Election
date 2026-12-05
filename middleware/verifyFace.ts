import type { Request, Response, NextFunction } from "express";

interface AuthenticatedUser {
  id: string;
  email: string;
  role: string;
  voterId?: string;
}
import { Database } from "../src/db/dbService";
import { FaceVerificationService } from "../services/faceVerification.service";
import { FallbackVerificationService } from "../services/fallbackVerification.service";
import { AuditService } from "../services/audit.service";
import { CacheService } from "../services/cache.service";
import { FraudDetectionService } from "../services/fraudDetection.service";

// Extended Request interface
interface FaceVerificationRequest extends Request {
  id?: string;
  user: AuthenticatedUser;
  faceVerification?: {
    id: string;
    sessionId: string;
    verifiedAt: Date;
    matchScore: number;
    livenessScore: number;
    template: number[];
    method: string;
    deviceInfo: any;
    expiresAt: Date;
    isFallbackToken?: boolean;
    rawFallbackToken?: string;
    isWebAuthnAssertion?: boolean;
    webauthnAssertionId?: string;
  };
}

// Configuration constants
const CONFIG = {
  VERIFICATION_EXPIRY: 15 * 60 * 1000, // 15 minutes
  MIN_MATCH_SCORE: 0.60, // 60% minimum match
  MIN_LIVENESS_SCORE: 0.50, // 50% minimum liveness
  MAX_VERIFICATION_AGE: 30 * 60 * 1000, // 30 minutes max age
  RETRY_COOLDOWN: 5 * 60 * 1000, // 5 minutes between retries
  MAX_DAILY_ATTEMPTS: 20,
  SUSPICIOUS_THRESHOLD: 5, // Flag after 5 suspicious activities
};

interface VerificationRequirements {
  requireLiveness: boolean;
  requireDocumentMatch: boolean;
  minimumMatchScore: number;
  minimumLivenessScore: number;
  maxVerificationAge: number;
  requireChallengeResponse: boolean;
  requireServerAuthoritative?: boolean;
}

export async function verifyFace(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const authReq = req as FaceVerificationRequest;
  const startTime = Date.now();
  const requestId =
    authReq.id ||
    `vfy_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

  try {
    // Never accept security threshold or liveness overrides from client req.body
    const {
      electionId,
      faceVerificationId,
      fallbackToken,
      webauthnAssertionId,
    } = req.body || {};

    // Validate election ID
    if (!electionId) {
      return res.status(400).json({
        error: "ELECTION_REQUIRED",
        message: "Election selection is required before voting.",
        code: "ERR_ELECTION_REQUIRED",
        requestId,
      });
    }

    // Check if election exists and is active
    let election = await Database.findElectionById(electionId);
    if (!election) {
      const elections = Database.getElections();
      election = elections.find((e) => e.id === electionId) || null;
    }

    if (!election) {
      return res.status(404).json({
        error: "ELECTION_NOT_FOUND",
        message: "The specified election does not exist.",
        code: "ERR_ELECTION_NOT_FOUND",
        requestId,
      });
    }

    // Mandatory profile completion check
    const userRecord = Database.getUsers().find((u) => u.id === authReq.user.id);
    if (!userRecord || !userRecord.isProfileComplete) {
      return res.status(403).json({
        error: "PROFILE_INCOMPLETE",
        message: "Mandatory profile completion is required before face verification and voting.",
        code: "ERR_PROFILE_INCOMPLETE",
        requestId,
      });
    }

    // Election is active if status === "Active" (also supports legacy isActive boolean)
    if (election.status !== "Active" && !(election as any).isActive) {
      return res.status(400).json({
        error: "ELECTION_INACTIVE",
        message: "This election is not currently active.",
        code: "ERR_ELECTION_INACTIVE",
        requestId,
      });
    }

    // Get user's IP and device info for security
    const clientIp = getClientIp(req);
    const userAgent = req.headers["user-agent"] || "Unknown";
    const deviceFingerprint = req.headers["x-device-fingerprint"] as string;

    // 1. Evaluate supervised dual-control fallback token FIRST (before biometric-failure
    // fraud lockout so legitimately false-rejected voters with officer-approved tokens
    // are never disenfranchised). Fail closed on disabled or malformed tokens.
    if (fallbackToken !== undefined && fallbackToken !== null && fallbackToken !== "") {
      if (process.env.ENABLE_SUPERVISED_FALLBACK === "false") {
        return res.status(503).json({
          error: "FALLBACK_DISABLED",
          message: "Supervised fallback verification is currently disabled.",
          code: "ERR_FALLBACK_DISABLED",
          requestId,
        });
      }
      if (
        typeof fallbackToken !== "string" ||
        !fallbackToken.trim().startsWith("fbk_")
      ) {
        await AuditService.logSecurityEvent({
          userId: authReq.user.id,
          event: "MALFORMED_FALLBACK_TOKEN",
          details: `Malformed fallback token presented for election ${electionId}`,
          ip: clientIp,
          userAgent,
          severity: "WARNING",
        });
        return res.status(403).json({
          error: "INVALID_FALLBACK_TOKEN",
          message: "Supervised fallback token is malformed or invalid.",
          code: "ERR_INVALID_FALLBACK_TOKEN",
          requestId,
        });
      }

      const usableFallback = await FallbackVerificationService.findUsableFallbackToken(
        fallbackToken.trim(),
        authReq.user.id,
        electionId,
      );
      if (usableFallback) {
        await AuditService.logVerificationEvent({
          userId: authReq.user.id,
          action: "SUPERVISED_FALLBACK_VERIFIED",
          electionId,
          context: { ip: clientIp, userAgent, requestId },
          metadata: {
            fallbackRequestId: usableFallback.id,
            method: "supervised-fallback",
            processingTime: Date.now() - startTime,
          },
        });

        authReq.faceVerification = {
          id: usableFallback.id,
          sessionId: usableFallback.id,
          verifiedAt: new Date(usableFallback.approvedAt || usableFallback.appealDecidedAt || Date.now()),
          matchScore: 1,
          livenessScore: 1,
          template: [],
          method: "supervised-fallback",
          deviceInfo: { userAgent },
          expiresAt: new Date(usableFallback.tokenExpiresAt || Date.now() + 60000),
          isFallbackToken: true,
          rawFallbackToken: fallbackToken.trim(),
        };

        res.setHeader("X-Verification-Method", "supervised-fallback");
        return next();
      }

      await AuditService.logSecurityEvent({
        userId: authReq.user.id,
        event: "INVALID_FALLBACK_TOKEN",
        details: `Invalid, expired, or already-used fallback token presented for election ${electionId}`,
        ip: clientIp,
        userAgent,
        severity: "WARNING",
      });
      return res.status(403).json({
        error: "INVALID_FALLBACK_TOKEN",
        message: "Supervised fallback token is invalid, expired, or already used.",
        code: "ERR_INVALID_FALLBACK_TOKEN",
        requestId,
      });
    }

    // 1b. Evaluate server-verified W3C WebAuthn Platform Biometric assertion if provided
    if (typeof webauthnAssertionId === "string" && webauthnAssertionId.trim()) {
      const usableAssertion = await Database.getUsableWebAuthnAssertion(
        webauthnAssertionId.trim(),
        authReq.user.id,
        electionId,
      );
      if (usableAssertion && usableAssertion.userVerified) {
        await AuditService.logVerificationEvent({
          userId: authReq.user.id,
          action: "PLATFORM_BIOMETRIC_VERIFIED",
          electionId,
          context: { ip: clientIp, userAgent, requestId },
          metadata: {
            assertionId: usableAssertion.id,
            modalityClaim: usableAssertion.modalityClaim,
            processingTime: Date.now() - startTime,
          },
        });
        authReq.faceVerification = {
          id: usableAssertion.id,
          sessionId: usableAssertion.id,
          verifiedAt: new Date(usableAssertion.verifiedAt || Date.now()),
          matchScore: 1,
          livenessScore: 1,
          template: [],
          method: "platform-biometric-webauthn",
          deviceInfo: { userAgent },
          expiresAt: new Date(usableAssertion.expiresAt || Date.now() + 60000),
          isWebAuthnAssertion: true,
          webauthnAssertionId: usableAssertion.id,
        };
        res.setHeader("X-Verification-Method", "platform-biometric-webauthn");
        return next();
      }
      return res.status(403).json({
        error: "INVALID_WEBAUTHN_ASSERTION",
        message: "Platform biometric assertion is invalid, expired, or already used.",
        code: "ERR_INVALID_WEBAUTHN_ASSERTION",
        requestId,
      });
    }

    // Check for suspicious activity (biometric verification paths)
    const fraudCheck = await FraudDetectionService.checkUserActivity(
      authReq.user.id,
      clientIp,
      deviceFingerprint,
    );

    if (fraudCheck.isSuspicious) {
      await AuditService.logSecurityEvent({
        userId: authReq.user.id,
        event: "SUSPICIOUS_ACTIVITY_DETECTED",
        details: fraudCheck.reason,
        ip: clientIp,
        userAgent,
        severity: "CRITICAL",
      });

      return res.status(403).json({
        error: "SECURITY_RISK_DETECTED",
        message: "Suspicious activity detected. Please contact support or request supervised fallback verification.",
        code: "ERR_SECURITY_RISK",
        requestId,
      });
    }

    // Check 24-hour rate limiting for verification attempts
    const recentAttempts = await Database.getRecentVerificationAttempts(
      authReq.user.id,
      24 * 60 * 60 * 1000,
    );
    const recentAttemptCount = Array.isArray(recentAttempts)
      ? recentAttempts.length
      : Number(recentAttempts) || 0;

    if (recentAttemptCount >= CONFIG.MAX_DAILY_ATTEMPTS) {
      return res.status(429).json({
        error: "TOO_MANY_ATTEMPTS",
        message:
          "Maximum verification attempts reached. Please try again later or request supervised fallback verification.",
        code: "ERR_RATE_LIMIT",
        retryAfter: Math.ceil(CONFIG.RETRY_COOLDOWN / 60000) + " minutes",
        requestId,
      });
    }

    // Stage D Security Fix (FACE-01): Always validate authoritatively against DB using full
    // election securityLevel requirements — NEVER bypass via CacheService shortcut!
    await CacheService.delete(`face_verify:${authReq.user.id}:${electionId}`);

    // Set verification requirements strictly from server-side election security level
    const requirements = getVerificationRequirements(election.securityLevel);

    // Find usable verification
    const verification = await FaceVerificationService.findUsableVerification(
      authReq.user.id,
      electionId,
      faceVerificationId,
      requirements,
    );

    if (!verification) {
      // Determine the reason for failure
      const lastAttempt = await FaceVerificationService.getLastVerification(
        authReq.user.id,
        electionId,
      );

      let errorCode = "FACE_VERIFICATION_REQUIRED";
      let errorMessage = "Live face verification required before voting.";
      let errorDetails: any = {};

      if (lastAttempt) {
        if (
          lastAttempt.expiresAt &&
          new Date(lastAttempt.expiresAt) < new Date()
        ) {
          errorCode = "VERIFICATION_EXPIRED";
          errorMessage =
            "Your face verification has expired. Please re-verify.";
          errorDetails.expiredAt = lastAttempt.expiresAt;
        } else if (lastAttempt.matchScore < requirements.minimumMatchScore) {
          errorCode = "LOW_MATCH_SCORE";
          errorMessage = "Face match score is below required threshold.";
          errorDetails.matchScore = lastAttempt.matchScore;
          errorDetails.requiredScore = requirements.minimumMatchScore;
        } else if (
          requirements.requireLiveness &&
          lastAttempt.livenessScore < requirements.minimumLivenessScore
        ) {
          errorCode = "LIVENESS_CHECK_FAILED";
          errorMessage =
            "Liveness detection failed. Please try again in better lighting.";
          errorDetails.livenessScore = lastAttempt.livenessScore;
          errorDetails.requiredScore = requirements.minimumLivenessScore;
        }
      }

      // Log failed verification attempt
      const ip = clientIp;
      await Database.addAuditLog(
        authReq.user.id,
        authReq.user.email,
        `Voting rejected for election "${electionId}": ${errorMessage}`,
        ip,
        userAgent,
      );

      // Track failed attempt for rate limiting
      await Database.recordVerificationAttempt(
        authReq.user.id,
        electionId,
        false,
      );

      // Check if we should escalate to fraud detection
      const failedCount = await Database.getFailedVerificationCount(
        authReq.user.id,
        CONFIG.SUSPICIOUS_THRESHOLD,
      );

      if (failedCount >= CONFIG.SUSPICIOUS_THRESHOLD) {
        await FraudDetectionService.flagUser(authReq.user.id, {
          reason: "Multiple failed face verifications",
          count: failedCount,
          ip: clientIp,
          userAgent,
        });
      }

      return res.status(403).json({
        error: errorCode,
        message: errorMessage,
        code: `ERR_${errorCode}`,
        details: errorDetails,
        requestId,
        nextSteps: {
          action: "reverify",
          endpoint: "/api/face/start",
          requirements: {
            livenessRequired: requirements.requireLiveness,
            minimumMatchScore: requirements.minimumMatchScore,
            minimumLivenessScore: requirements.minimumLivenessScore,
          },
        },
      });
    }

    // Additional security checks for sensitive elections
    if (
      election.securityLevel === "HIGH" ||
      election.securityLevel === "CRITICAL"
    ) {
      // Verify IP consistency
      if (verification.ipAddress && verification.ipAddress !== clientIp) {
        await AuditService.logSecurityEvent({
          userId: authReq.user.id,
          event: "IP_MISMATCH",
          details: `Verification IP: ${verification.ipAddress}, Current IP: ${clientIp}`,
          ip: clientIp,
          userAgent,
          severity: "WARNING",
        });

        return res.status(403).json({
          error: "IP_MISMATCH",
          message: "Verification must be completed from the same network.",
          code: "ERR_IP_MISMATCH",
          requestId,
        });
      }

      // Verify device fingerprint consistency
      if (
        verification.deviceFingerprint &&
        verification.deviceFingerprint !== deviceFingerprint &&
        election.securityLevel === "CRITICAL"
      ) {
        return res.status(403).json({
          error: "DEVICE_MISMATCH",
          message: "Verification must be completed from the same device.",
          code: "ERR_DEVICE_MISMATCH",
          requestId,
        });
      }
    }

    // Cache successful verification
    await CacheService.set(
      `face_verify:${authReq.user.id}:${electionId}`,
      JSON.stringify(verification),
      Math.floor(CONFIG.VERIFICATION_EXPIRY / 1000), // TTL in seconds
    );

    // Log successful verification
    await AuditService.logVerificationEvent({
      userId: authReq.user.id,
      action: "VERIFICATION_SUCCESS",
      electionId,
      context: {
        ip: clientIp,
        userAgent,
        requestId,
      },
      metadata: {
        verificationId: verification.id,
        status: "SUCCESS",
        matchScore: verification.matchScore,
        livenessScore: verification.livenessScore,
        deviceFingerprint,
        processingTime: Date.now() - startTime,
      },
    });

    // Track successful attempt
    await Database.recordVerificationAttempt(authReq.user.id, electionId, true);

    // Attach verification to request
    authReq.faceVerification = verification;

    // Add security headers
    const expiresIso = verification.expiresAt
      ? typeof verification.expiresAt === "string"
        ? verification.expiresAt
        : typeof verification.expiresAt.toISOString === "function"
          ? verification.expiresAt.toISOString()
          : String(verification.expiresAt)
      : new Date(Date.now() + CONFIG.VERIFICATION_EXPIRY).toISOString();

    res.setHeader("X-Verification-Id", verification.id || "");
    res.setHeader("X-Verification-Expires", expiresIso);
    res.setHeader("X-Verification-Method", verification.method || verification.verificationMethod || "standard");

    next();
  } catch (error: any) {
    console.error("Face verification middleware error:", {
      error: error.message,
      stack: error.stack,
      userId: authReq.user?.id,
      electionId: req.body?.electionId,
      requestId,
    });

    // Log critical error
    await AuditService.logSecurityEvent({
      userId: authReq.user?.id,
      event: "VERIFICATION_MIDDLEWARE_ERROR",
      details: error.message,
      ip: getClientIp(req),
      userAgent: req.headers["user-agent"] || "Unknown",
      severity: "CRITICAL",
    });

    return res.status(500).json({
      error: "VERIFICATION_ERROR",
      message: "An unexpected error occurred during face verification.",
      code: "ERR_INTERNAL",
      requestId,
      retry: true,
    });
  }
}

// Helper Functions
function getClientIp(req: Request): string {
  // Rely on Express's trust-proxy-validated req.ip rather than spoofable raw X-Forwarded-For
  return req.ip || req.socket.remoteAddress || "127.0.0.1";
}

function getVerificationRequirements(
  securityLevel: string = "STANDARD",
  overrides: Partial<VerificationRequirements> = {},
): VerificationRequirements {
  const enforceServerInStandard =
    process.env.ALLOW_BROWSER_ONLY_BIOMETRICS === "false" ||
    (process.env.NODE_ENV === "production" &&
      process.env.ALLOW_BROWSER_ONLY_BIOMETRICS !== "true");

  const baseRequirements: Record<string, VerificationRequirements> = {
    LOW: {
      requireLiveness: false,
      requireDocumentMatch: false,
      minimumMatchScore: 0.60,
      minimumLivenessScore: 0.50,
      maxVerificationAge: 30 * 60 * 1000, // 30 minutes
      requireChallengeResponse: false,
      requireServerAuthoritative: false,
    },
    STANDARD: {
      requireLiveness: true,
      requireDocumentMatch: false,
      minimumMatchScore: 0.60,
      minimumLivenessScore: 0.50,
      maxVerificationAge: 15 * 60 * 1000, // 15 minutes
      requireChallengeResponse: enforceServerInStandard,
      requireServerAuthoritative: enforceServerInStandard,
    },
    HIGH: {
      requireLiveness: true,
      requireDocumentMatch: false,
      minimumMatchScore: 0.60,
      minimumLivenessScore: 0.50,
      maxVerificationAge: 10 * 60 * 1000, // 10 minutes
      requireChallengeResponse: true,
      requireServerAuthoritative: true,
    },
    CRITICAL: {
      requireLiveness: true,
      requireDocumentMatch: false,
      minimumMatchScore: 0.60,
      minimumLivenessScore: 0.50,
      maxVerificationAge: 5 * 60 * 1000, // 5 minutes
      requireChallengeResponse: true,
      requireServerAuthoritative: true,
    },
  };

  const requirements =
    baseRequirements[securityLevel] || baseRequirements.STANDARD;

  return {
    ...requirements,
    ...overrides,
  };
}

// Export types for use in other modules
export type { FaceVerificationRequest, VerificationRequirements };
