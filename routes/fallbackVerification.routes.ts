import { Router } from "express";
import { z } from "zod";
import { Database } from "../src/db/dbService.js";
import { FallbackVerificationService } from "../services/fallbackVerification.service.js";

const requestFallbackSchema = z.object({
  electionId: z.string().min(1).max(100).trim(),
  reason: z.enum(["accessibility", "camera_unavailable", "inconclusive_biometric"]),
  notes: z.string().max(500).optional(),
});

const intakeSchema = z.object({
  recommendApprove: z.boolean(),
  notes: z.string().min(5, "Verification checklist notes are required.").max(500),
});

const dualApprovalSchema = z.object({
  approve: z.boolean(),
  stepUpPassword: z.string().min(1, "Step-up password is required."),
  notes: z.string().min(5, "Approval/denial rationale is required.").max(500),
});

const appealSubmitSchema = z.object({
  appealReason: z.string().min(10, "Please explain the basis for your appeal.").max(600),
});

const appealDecisionSchema = z.object({
  approve: z.boolean(),
  stepUpPassword: z.string().min(1, "Step-up password is required."),
  decisionNotes: z.string().min(5, "Written oversight rationale is required.").max(500),
});

function getClientIp(req: any): string {
  return (
    (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() ||
    req.socket?.remoteAddress ||
    "127.0.0.1"
  );
}

function sendErr(res: any, err: any) {
  const status = err?.status || (err?.name === "ZodError" ? 400 : 500);
  return res.status(status).json({
    error: err?.message || "Fallback verification request error.",
    code: err?.code || (err?.name === "ZodError" ? "VALIDATION_ERROR" : "FALLBACK_ERROR"),
  });
}

export function createFallbackVerificationRouter(
  authenticateToken: any,
  requireRoles: (...roles: string[]) => any,
) {
  const router = Router();

  // Voter endpoints
  router.post("/face/fallback/request", authenticateToken, async (req: any, res: any) => {
    try {
      const input = requestFallbackSchema.parse(req.body);
      const user = await Database.getUserById(req.user.id);
      if (!user) return res.status(404).json({ error: "User not found." });

      const created = await FallbackVerificationService.requestFallback({
        voter: user,
        electionId: input.electionId,
        reason: input.reason,
        notes: input.notes,
        ip: getClientIp(req),
        userAgent: req.headers["user-agent"] || "Unknown",
      });

      return res.status(201).json({
        success: true,
        requestId: created.id,
        request: FallbackVerificationService.sanitizeForResponse(created),
      });
    } catch (err) {
      return sendErr(res, err);
    }
  });

  router.get("/face/fallback/my-requests", authenticateToken, async (req: any, res: any) => {
    try {
      const items = await Database.getFallbackRequests({ userId: req.user.id });
      return res.json({
        requests: items.map((r: any) => FallbackVerificationService.sanitizeForResponse(r)),
      });
    } catch (err) {
      return sendErr(res, err);
    }
  });

  router.post("/face/fallback/:id/appeal", authenticateToken, async (req: any, res: any) => {
    try {
      const input = appealSubmitSchema.parse(req.body);
      const user = await Database.getUserById(req.user.id);
      if (!user) return res.status(404).json({ error: "User not found." });

      const updated = await FallbackVerificationService.submitAppeal({
        requestId: req.params.id,
        voter: user,
        appealReason: input.appealReason,
        ip: getClientIp(req),
        userAgent: req.headers["user-agent"] || "Unknown",
      });

      return res.json({
        success: true,
        request: FallbackVerificationService.sanitizeForResponse(updated),
      });
    } catch (err) {
      return sendErr(res, err);
    }
  });

  // Admin / Officer Governance Endpoints (Auditor is strictly read-only)
  router.get(
    "/admin/face/fallback",
    authenticateToken,
    requireRoles("Super Administrator", "Administrator", "Election Officer", "Auditor"),
    async (req: any, res: any) => {
      try {
        const electionId =
          typeof req.query.electionId === "string" ? req.query.electionId : undefined;
        const items = await Database.getFallbackRequests(
          electionId ? { electionId } : {},
        );
        return res.json({
          requests: items.map((r: any) => FallbackVerificationService.sanitizeForResponse(r)),
        });
      } catch (err) {
        return sendErr(res, err);
      }
    },
  );

  router.post(
    "/admin/face/fallback/:id/intake",
    authenticateToken,
    requireRoles("Super Administrator", "Administrator", "Election Officer"),
    async (req: any, res: any) => {
      try {
        const input = intakeSchema.parse(req.body);
        const officer = await Database.getUserById(req.user.id);
        if (!officer) return res.status(404).json({ error: "Officer account not found." });

        const updated = await FallbackVerificationService.recordIntakeReview({
          requestId: req.params.id,
          officer,
          recommendApprove: input.recommendApprove,
          notes: input.notes,
          ip: getClientIp(req),
          userAgent: req.headers["user-agent"] || "Unknown",
        });

        return res.json({
          success: true,
          request: FallbackVerificationService.sanitizeForResponse(updated),
        });
      } catch (err) {
        return sendErr(res, err);
      }
    },
  );

  router.post(
    "/admin/face/fallback/:id/approve",
    authenticateToken,
    requireRoles("Super Administrator", "Administrator", "Election Officer"),
    async (req: any, res: any) => {
      try {
        const input = dualApprovalSchema.parse(req.body);
        const approver = await Database.getUserById(req.user.id);
        if (!approver) return res.status(404).json({ error: "Approver account not found." });

        const result = await FallbackVerificationService.approveWithDualControl({
          requestId: req.params.id,
          approver,
          stepUpPassword: input.stepUpPassword,
          approve: input.approve,
          notes: input.notes,
          ip: getClientIp(req),
          userAgent: req.headers["user-agent"] || "Unknown",
        });

        return res.json({
          success: true,
          request: FallbackVerificationService.sanitizeForResponse(result.request),
          ...(result.fallbackToken
            ? {
                fallbackToken: result.fallbackToken,
                tokenExpiresAt: result.tokenExpiresAt,
              }
            : {}),
        });
      } catch (err) {
        return sendErr(res, err);
      }
    },
  );

  router.post(
    "/admin/face/fallback/:id/appeal-decision",
    authenticateToken,
    requireRoles("Super Administrator", "Administrator"),
    async (req: any, res: any) => {
      try {
        const input = appealDecisionSchema.parse(req.body);
        const officer = await Database.getUserById(req.user.id);
        if (!officer) return res.status(404).json({ error: "Oversight officer account not found." });

        const result = await FallbackVerificationService.decideAppeal({
          requestId: req.params.id,
          appealsOfficer: officer,
          stepUpPassword: input.stepUpPassword,
          approve: input.approve,
          decisionNotes: input.decisionNotes,
          ip: getClientIp(req),
          userAgent: req.headers["user-agent"] || "Unknown",
        });

        return res.json({
          success: true,
          request: FallbackVerificationService.sanitizeForResponse(result.request),
          ...(result.fallbackToken
            ? {
                fallbackToken: result.fallbackToken,
                tokenExpiresAt: result.tokenExpiresAt,
              }
            : {}),
        });
      } catch (err) {
        return sendErr(res, err);
      }
    },
  );

  return router;
}
