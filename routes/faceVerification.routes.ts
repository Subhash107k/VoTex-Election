import { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { FaceVerificationController } from "../controllers/faceVerification.controller.js";
import { auditLogger } from "../middleware/audit.middleware.js";
import { deviceFingerprint } from "../middleware/deviceFingerprint.middleware.js";
import { biometricConsent } from "../middleware/biometricConsent.middleware.js";

const ADMIN_ROLES = new Set([
  "Super Administrator",
  "Administrator",
  "Election Officer",
]);

export function createFaceVerificationRouter(authenticateToken: any) {
  const router = Router();
  const skipInVitest = () =>
    process.env.VITEST === "true" && process.env.TEST_ENFORCE_RATE_LIMITS !== "true";

  const faceLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
      error: "Too many face verification attempts. Please wait before retrying.",
      retryAfter: "15 minutes",
      code: "RATE_LIMIT_EXCEEDED",
    },
    keyGenerator: (req: any) => {
      // Never key rate limits on client-spoofable raw X-Forwarded-For headers
      const ip = ipKeyGenerator(req.ip || req.socket?.remoteAddress || "127.0.0.1");
      return `${req.user?.id || "anon"}_${ip}`;
    },
    skip: skipInVitest,
  });

  const failedAttemptLimiter = rateLimit({
    windowMs: 30 * 60 * 1000,
    max: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    skip: skipInVitest,
    message: {
      error:
        "Account temporarily locked due to multiple failed face verification attempts.",
      retryAfter: "30 minutes",
      code: "ACCOUNT_LOCKED",
    },
    keyGenerator: (req: any) => `failed_face_${req.user?.id || "anon"}`,
  });

  const uploadLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    skip: skipInVitest,
    message: {
      error: "Upload limit reached. Please try again later.",
      code: "UPLOAD_LIMIT_EXCEEDED",
    },
  });

  router.use(authenticateToken);
  router.use(deviceFingerprint());
  router.use(biometricConsent());
  router.use(auditLogger("face-verification"));

  router.get("/health", (req: any, res: any) => {
    res.json({
      status: "operational",
      service: "face-verification",
      version: "2.0.0",
      timestamp: new Date().toISOString(),
    });
  });

  router.post("/start", faceLimiter, FaceVerificationController.start);
  router.post(
    "/verify",
    faceLimiter,
    failedAttemptLimiter,
    FaceVerificationController.verify,
  );
  router.post(
    "/match",
    faceLimiter,
    failedAttemptLimiter,
    FaceVerificationController.match,
  );
  router.get("/status", faceLimiter, FaceVerificationController.status);
  router.get("/history", faceLimiter, FaceVerificationController.history);
  router.get("/template", FaceVerificationController.getTemplate);
  router.put(
    "/template",
    faceLimiter,
    failedAttemptLimiter,
    uploadLimiter,
    FaceVerificationController.updateTemplate,
  );
  router.delete(
    "/data",
    rateLimit({
      windowMs: 24 * 60 * 60 * 1000,
      max: 2,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      skip: skipInVitest,
      message: {
        error: "Face data deletion is limited.",
        code: "DELETION_LIMITED",
      },
    }),
    FaceVerificationController.deleteFaceData,
  );
  router.post("/challenge", faceLimiter, FaceVerificationController.getChallenge);
  router.post(
    "/challenge/verify",
    faceLimiter,
    failedAttemptLimiter,
    uploadLimiter,
    FaceVerificationController.verifyChallenge,
  );
  router.post("/compare", faceLimiter, FaceVerificationController.compareFaces);
  router.get(
    "/liveness/:sessionId",
    faceLimiter,
    FaceVerificationController.getLivenessScore,
  );
  router.get(
    "/report/:sessionId",
    faceLimiter,
    FaceVerificationController.getVerificationReport,
  );
  router.post(
    "/batch-verify",
    rateLimit({
      windowMs: 60 * 60 * 1000,
      max: 10,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      skip: (req: any) => skipInVitest() || !ADMIN_ROLES.has(req.user?.role),
    }),
    FaceVerificationController.batchVerify,
  );
  router.get(
    "/stats",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 30,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      skip: (req: any) => skipInVitest() || !ADMIN_ROLES.has(req.user?.role),
    }),
    FaceVerificationController.getStats,
  );
  router.post("/webhook", FaceVerificationController.handleWebhook);

  router.use((err: any, req: any, res: any, _next: any) => {
    if (err.type === "entity.too.large") {
      return res.status(413).json({
        error: "Image too large",
        message: "Face image exceeds maximum size limit.",
        code: "IMAGE_TOO_LARGE",
      });
    }
    if (err.name === "ValidationError") {
      return res.status(400).json({
        error: "Validation failed",
        message: err.message,
        code: "VALIDATION_ERROR",
        details: err.details,
      });
    }
    return res.status(err.status || 500).json({
      error: "Face verification service error",
      message:
        process.env.NODE_ENV === "production"
          ? "An unexpected error occurred"
          : err.message,
      code: err.code || "INTERNAL_ERROR",
      requestId: req.id,
    });
  });

  return router;
}
