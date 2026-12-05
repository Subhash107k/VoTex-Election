import { Router } from "express";
import { z } from "zod";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { Database } from "../src/db/dbService.js";
import { WebAuthnService } from "../services/webauthn.service.js";
import {
  DOCUMENTED_FINGERPRINT_PAD_LIMITATIONS,
  FingerprintScannerService,
} from "../services/fingerprintScanner.service.js";
import { AuditService } from "../services/audit.service.js";
import { CacheService } from "../services/cache.service.js";

const registerVerifySchema = z.object({
  challengeId: z.string().min(4).max(120),
  credentialId: z.string().min(8).max(512),
  publicKeySpkiB64: z.string().min(32).max(2048),
  algorithm: z.union([z.literal(-7), z.literal(-8), z.literal(-257)]),
  clientDataJSONB64Url: z.string().min(16).max(4096),
  authenticatorDataB64Url: z.string().min(32).max(4096),
  transports: z.array(z.string().max(32)).max(8).optional(),
  deviceLabel: z.string().max(80).optional(),
});

const authOptionsSchema = z.object({
  electionId: z.string().min(2).max(120),
});

const authVerifySchema = z.object({
  electionId: z.string().min(2).max(120),
  challengeId: z.string().min(4).max(120),
  credentialId: z.string().min(8).max(512),
  clientDataJSONB64Url: z.string().min(16).max(4096),
  authenticatorDataB64Url: z.string().min(32).max(4096),
  signatureB64Url: z.string().min(32).max(2048),
});

export function createFingerprintRouter(authenticateToken: any) {
  const router = Router();
  const skipInVitest = () =>
    process.env.VITEST === "true" && process.env.TEST_ENFORCE_RATE_LIMITS !== "true";

  const biometricLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 25,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    skip: skipInVitest,
    keyGenerator: (req: any) =>
      `${req.user?.id || "anon"}_${ipKeyGenerator(req.ip || "127.0.0.1")}`,
    message: {
      error: "Too many biometric authentication attempts. Please wait before retrying.",
      code: "RATE_LIMIT_EXCEEDED",
    },
  });

  // Election-specific authentication policy (never requires BOTH face & fingerprint;
  // always preserves accessible supervised fallback so no voter is disenfranchised)
  router.get("/biometrics/policy/:electionId", authenticateToken, (req: any, res: any) => {
    const election = Database.getElections().find(
      (e) => e.id === req.params.electionId,
    );
    if (!election) {
      return res.status(404).json({ error: "Election not found", code: "ELECTION_NOT_FOUND" });
    }
    const scannerAllowlist = FingerprintScannerService.getAllowlist();
    return res.json({
      electionId: election.id,
      securityLevel: election.securityLevel || "STANDARD",
      requireBothFaceAndFingerprint: false,
      allowedMethods: [
        "face",
        "platform_biometric",
        ...(scannerAllowlist.length > 0 ? ["dedicated_fingerprint"] : []),
        ...(process.env.ENABLE_SUPERVISED_FALLBACK !== "false"
          ? ["supervised_fallback"]
          : []),
      ],
      dedicatedScannerConfigured: scannerAllowlist.length > 0,
      cameraFingerprintCaptureSupported: false,
      cameraFingerprintReason: "CAMERA_CAPTURE_UNSUPPORTED",
      platformBiometricModalityClaim: "PLATFORM_BIOMETRIC_AUTHENTICATION",
      fingerprintPadLimitations: DOCUMENTED_FINGERPRINT_PAD_LIMITATIONS,
    });
  });

  // WebAuthn Platform Biometric Registration
  router.post(
    "/biometrics/webauthn/register/options",
    authenticateToken,
    biometricLimiter,
    async (req: any, res: any) => {
      try {
        const user = await Database.getUserById(req.user.id);
        if (!user) return res.status(404).json({ error: "User not found" });
        const options = await WebAuthnService.generateRegistrationOptions({
          user,
          originHeader: req.headers.origin as string | undefined,
        });
        res.setHeader("Cache-Control", "no-store");
        return res.json({ success: true, ...options });
      } catch (error: any) {
        const status = typeof error?.status === "number" ? error.status : 500;
        return res.status(status).json({
          success: false,
          error: error?.code || "WEBAUTHN_REGISTER_OPTIONS_FAILED",
          code: error?.code || "WEBAUTHN_REGISTER_OPTIONS_FAILED",
          message: error?.message || "Could not create registration challenge.",
        });
      }
    },
  );

  router.post(
    "/biometrics/webauthn/register/verify",
    authenticateToken,
    biometricLimiter,
    async (req: any, res: any) => {
      try {
        const parsed = registerVerifySchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            success: false,
            error: "VALIDATION_ERROR",
            code: "VALIDATION_ERROR",
            details: parsed.error.issues,
          });
        }
        const user = await Database.getUserById(req.user.id);
        if (!user) return res.status(404).json({ error: "User not found" });

        const credential = await WebAuthnService.verifyRegistrationResponse({
          user,
          ...parsed.data,
        });

        await AuditService.logSecurityEvent({
          userId: user.id,
          event: "WEBAUTHN_PLATFORM_CREDENTIAL_ENROLLED",
          details: `modalityClaim=${credential.modalityClaim} credentialRecordId=${credential.id}`,
          ip: req.ip || "127.0.0.1",
          userAgent: req.headers["user-agent"] || "Unknown",
          severity: "INFO",
        });

        res.setHeader("Cache-Control", "no-store");
        return res.status(201).json({
          success: true,
          credential: {
            id: credential.id,
            credentialId: credential.credentialId,
            deviceLabel: credential.deviceLabel,
            modalityClaim: credential.modalityClaim,
            status: credential.status,
            createdAt: credential.createdAt,
          },
        });
      } catch (error: any) {
        const status = typeof error?.status === "number" ? error.status : 500;
        return res.status(status).json({
          success: false,
          error: error?.code || "WEBAUTHN_REGISTER_VERIFY_FAILED",
          code: error?.code || "WEBAUTHN_REGISTER_VERIFY_FAILED",
          message: error?.message || "Credential registration verification failed.",
        });
      }
    },
  );

  // WebAuthn Platform Biometric Election Authentication
  router.post(
    "/biometrics/webauthn/auth/options",
    authenticateToken,
    biometricLimiter,
    async (req: any, res: any) => {
      try {
        const parsed = authOptionsSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            success: false,
            error: "VALIDATION_ERROR",
            code: "VALIDATION_ERROR",
          });
        }
        const user = await Database.getUserById(req.user.id);
        if (!user) return res.status(404).json({ error: "User not found" });
        const options = await WebAuthnService.generateAuthenticationOptions({
          user,
          electionId: parsed.data.electionId,
          originHeader: req.headers.origin as string | undefined,
        });
        res.setHeader("Cache-Control", "no-store");
        return res.json({ success: true, ...options });
      } catch (error: any) {
        const status = typeof error?.status === "number" ? error.status : 500;
        return res.status(status).json({
          success: false,
          error: error?.code || "WEBAUTHN_AUTH_OPTIONS_FAILED",
          code: error?.code || "WEBAUTHN_AUTH_OPTIONS_FAILED",
          message: error?.message || "Could not create authentication challenge.",
        });
      }
    },
  );

  router.post(
    "/biometrics/webauthn/auth/verify",
    authenticateToken,
    biometricLimiter,
    async (req: any, res: any) => {
      try {
        const parsed = authVerifySchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({
            success: false,
            error: "VALIDATION_ERROR",
            code: "VALIDATION_ERROR",
            details: parsed.error.issues,
          });
        }
        const user = await Database.getUserById(req.user.id);
        if (!user) return res.status(404).json({ error: "User not found" });

        const assertion = await WebAuthnService.verifyAuthenticationResponse({
          user,
          ...parsed.data,
        });

        await AuditService.logSecurityEvent({
          userId: user.id,
          event: "WEBAUTHN_PLATFORM_ASSERTION_VERIFIED",
          details: `electionId=${assertion.electionId} modalityClaim=${assertion.modalityClaim}`,
          ip: req.ip || "127.0.0.1",
          userAgent: req.headers["user-agent"] || "Unknown",
          severity: "INFO",
        });

        res.setHeader("Cache-Control", "no-store");
        return res.status(200).json({
          success: true,
          webauthnAssertionId: assertion.id,
          electionId: assertion.electionId,
          modalityClaim: assertion.modalityClaim,
          expiresAt: assertion.expiresAt.toISOString(),
        });
      } catch (error: any) {
        const status = typeof error?.status === "number" ? error.status : 500;
        return res.status(status).json({
          success: false,
          error: error?.code || "WEBAUTHN_AUTH_VERIFY_FAILED",
          code: error?.code || "WEBAUTHN_AUTH_VERIFY_FAILED",
          message: error?.message || "Platform biometric authentication failed.",
        });
      }
    },
  );

  // List & Revoke User's Platform Biometric Credentials
  router.get(
    "/biometrics/webauthn/credentials",
    authenticateToken,
    async (req: any, res: any) => {
      const creds = await Database.getWebAuthnCredentialsByUser(req.user.id);
      return res.json({
        success: true,
        credentials: creds.map((c) => ({
          id: c.id,
          credentialId: c.credentialId,
          deviceLabel: c.deviceLabel,
          modalityClaim: c.modalityClaim,
          status: c.status,
          createdAt: c.createdAt,
          lastUsedAt: c.lastUsedAt,
          revokedAt: c.revokedAt,
        })),
      });
    },
  );

  router.delete(
    "/biometrics/webauthn/credentials/:id",
    authenticateToken,
    async (req: any, res: any) => {
      const revoked = await WebAuthnService.revokeCredential(
        req.user.id,
        req.params.id,
      );
      if (!revoked) {
        return res.status(404).json({
          success: false,
          error: "CREDENTIAL_NOT_FOUND",
          code: "CREDENTIAL_NOT_FOUND",
        });
      }
      await AuditService.logSecurityEvent({
        userId: req.user.id,
        event: "WEBAUTHN_CREDENTIAL_REVOKED",
        details: `credentialRecordId=${req.params.id}`,
        ip: req.ip || "127.0.0.1",
        userAgent: req.headers["user-agent"] || "Unknown",
        severity: "WARNING",
      });
      return res.json({ success: true, revoked: true });
    },
  );

  // Stage F: Hardware-Gated Dedicated Fingerprint Scanner Verification Endpoint
  router.post(
    "/biometrics/fingerprint/scanner/verify",
    authenticateToken,
    biometricLimiter,
    async (req: any, res: any) => {
      try {
        const result = await FingerprintScannerService.validateScannerCapture(
          req.body,
        );
        return res.status(result.accepted ? 200 : 422).json({
          success: result.accepted,
          ...result,
        });
      } catch (error: any) {
        const status = typeof error?.status === "number" ? error.status : 500;
        return res.status(status).json({
          success: false,
          error: error?.code || "SCANNER_VERIFICATION_FAILED",
          code: error?.code || "SCANNER_VERIFICATION_FAILED",
          message: error?.message || "Dedicated fingerprint scanner verification failed.",
        });
      }
    },
  );

  // Complete Fingerprint & Platform Biometric Erasure (GDPR / Privacy compliance)
  router.delete(
    "/biometrics/fingerprint/data",
    authenticateToken,
    async (req: any, res: any) => {
      if (req.body?.confirmation !== "DELETE_MY_FINGERPRINT_DATA") {
        return res.status(400).json({
          success: false,
          error: "CONFIRMATION_REQUIRED",
          code: "CONFIRMATION_REQUIRED",
          message:
            'Send { "confirmation": "DELETE_MY_FINGERPRINT_DATA" } to erase fingerprint & platform biometric data.',
        });
      }
      await Database.deleteFingerprintAndWebAuthnDataForUser(req.user.id);
      await CacheService.deletePattern(`face_*:${req.user.id}*`);
      await CacheService.deletePattern(`webauthn_*:${req.user.id}*`);
      await AuditService.logSecurityEvent({
        userId: req.user.id,
        event: "FINGERPRINT_AND_PLATFORM_BIOMETRIC_DATA_DELETED",
        ip: req.ip || "127.0.0.1",
        userAgent: req.headers["user-agent"] || "Unknown",
        severity: "WARNING",
      });
      return res.json({
        success: true,
        deletedAt: new Date().toISOString(),
        message: "All fingerprint templates, legacy scan images, and platform biometric credentials erased.",
      });
    },
  );

  return router;
}
