import crypto from "crypto";
import bcrypt from "bcryptjs";
import { Database, User } from "../src/db/dbService.js";
import { AuditService } from "./audit.service.js";

export type FallbackReason =
  | "accessibility"
  | "camera_unavailable"
  | "inconclusive_biometric";

export type FallbackStatus =
  | "Pending Intake"
  | "Pending Second Approval"
  | "Approved"
  | "Denied"
  | "Appeal Pending"
  | "Appeal Approved"
  | "Appeal Denied"
  | "Consumed"
  | "Expired";

export interface FallbackRequestRecord {
  id: string;
  userId: string;
  electionId: string;
  reason: FallbackReason;
  notes: string;
  status: FallbackStatus;
  createdAt: string;
  updatedAt: string;
  intakeOfficerId?: string;
  intakeNotes?: string;
  intakeAt?: string;
  approverOfficerId?: string;
  approvalNotes?: string;
  approvedAt?: string;
  deniedByOfficerId?: string;
  denialReason?: string;
  deniedAt?: string;
  appealReason?: string;
  appealedAt?: string;
  appealsOfficerId?: string;
  appealDecisionNotes?: string;
  appealDecidedAt?: string;
  tokenHash?: string | null; // SHA-256 hex ONLY — plaintext token is never stored
  tokenExpiresAt?: string | null;
  consumedAt?: string | null;
}

const FALLBACK_TOKEN_TTL_MS = 15 * 60 * 1000;

function sha256Hex(raw: string): string {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function assertFallbackEnabled(): void {
  if (process.env.ENABLE_SUPERVISED_FALLBACK === "false") {
    throw Object.assign(
      new Error("Supervised fallback verification is currently disabled."),
      { status: 503, code: "FALLBACK_DISABLED" },
    );
  }
}

async function verifyStepUpPassword(officer: User, stepUpPassword: string): Promise<void> {
  if (!stepUpPassword || typeof stepUpPassword !== "string") {
    throw Object.assign(
      new Error("Step-up re-authentication password is required for fallback approval."),
      { status: 401, code: "STEP_UP_AUTH_REQUIRED" },
    );
  }
  const dbOfficer = await Database.getUserById(officer.id);
  const hash = dbOfficer?.passwordHash || officer.passwordHash;
  if (!hash) {
    throw Object.assign(
      new Error("Officer credential verification unavailable."),
      { status: 401, code: "STEP_UP_AUTH_FAILED" },
    );
  }
  const ok = await bcrypt.compare(stepUpPassword, hash);
  if (!ok) {
    throw Object.assign(
      new Error("Step-up re-authentication failed. Invalid officer password."),
      { status: 401, code: "STEP_UP_AUTH_FAILED" },
    );
  }
}

export class FallbackVerificationService {
  static async requestFallback(params: {
    voter: User;
    electionId: string;
    reason: FallbackReason;
    notes?: string;
    ip?: string;
    userAgent?: string;
  }): Promise<FallbackRequestRecord> {
    assertFallbackEnabled();

    if (params.voter.isSuspended || !params.voter.isVerified || !params.voter.isApproved) {
      throw Object.assign(
        new Error("Only verified, approved, non-suspended voters may request supervised fallback verification."),
        { status: 403, code: "VOTER_NOT_ELIGIBLE" },
      );
    }

    const election = Database.getElections().find((e) => e.id === params.electionId);
    if (!election) {
      throw Object.assign(new Error("Election not found."), {
        status: 404,
        code: "ELECTION_NOT_FOUND",
      });
    }
    if (election.status !== "Active" && !(election as any).isActive) {
      throw Object.assign(new Error("Election is not currently active."), {
        status: 400,
        code: "ELECTION_INACTIVE",
      });
    }

    const now = new Date().toISOString();
    const record: FallbackRequestRecord = {
      id: `fbr_${crypto.randomUUID()}`,
      userId: params.voter.id,
      electionId: params.electionId,
      reason: params.reason,
      notes: (params.notes || "").trim().slice(0, 500),
      status: "Pending Intake",
      createdAt: now,
      updatedAt: now,
      tokenHash: null,
      tokenExpiresAt: null,
      consumedAt: null,
    };

    await Database.upsertFallbackRequest(record);
    await AuditService.logVerificationEvent({
      userId: params.voter.id,
      action: "FALLBACK_VERIFICATION_REQUESTED",
      electionId: params.electionId,
      context: { ip: params.ip, userAgent: params.userAgent },
      metadata: { fallbackRequestId: record.id, reason: record.reason },
    });

    return record;
  }

  /**
   * Step 1 of Dual Control (Intake Officer review):
   * Verifies voter credentials out-of-band and either forwards for Second Approval or denies.
   */
  static async recordIntakeReview(params: {
    requestId: string;
    officer: User;
    recommendApprove: boolean;
    notes: string;
    ip?: string;
    userAgent?: string;
  }): Promise<FallbackRequestRecord> {
    assertFallbackEnabled();

    const allowedRoles = ["Election Officer", "Administrator", "Super Administrator"];
    if (!allowedRoles.includes(params.officer.role)) {
      throw Object.assign(
        new Error("Insufficient role to perform fallback intake review."),
        { status: 403, code: "FORBIDDEN_ROLE" },
      );
    }

    const existing = (await Database.getFallbackRequestById(
      params.requestId,
    )) as FallbackRequestRecord | null;
    if (!existing) {
      throw Object.assign(new Error("Fallback verification request not found."), {
        status: 404,
        code: "FALLBACK_NOT_FOUND",
      });
    }
    if (existing.userId === params.officer.id) {
      throw Object.assign(
        new Error("Separation of duties violation: officers cannot review their own fallback request."),
        { status: 403, code: "SEPARATION_OF_DUTIES_VIOLATION" },
      );
    }
    if (existing.status !== "Pending Intake") {
      throw Object.assign(
        new Error(`Fallback request is in state "${existing.status}" and cannot undergo intake review.`),
        { status: 409, code: "INVALID_FALLBACK_STATE" },
      );
    }

    const now = new Date().toISOString();
    const updated: FallbackRequestRecord = {
      ...existing,
      intakeOfficerId: params.officer.id,
      intakeNotes: params.notes.trim().slice(0, 500),
      intakeAt: now,
      updatedAt: now,
      status: params.recommendApprove ? "Pending Second Approval" : "Denied",
      ...(params.recommendApprove
        ? {}
        : {
            deniedByOfficerId: params.officer.id,
            denialReason: params.notes.trim().slice(0, 500),
            deniedAt: now,
          }),
    };

    await Database.upsertFallbackRequest(updated);
    await AuditService.logSecurityEvent({
      userId: params.officer.id,
      event: params.recommendApprove
        ? "FALLBACK_INTAKE_RECOMMENDED"
        : "FALLBACK_INTAKE_DENIED",
      details: JSON.stringify({
        fallbackRequestId: updated.id,
        electionId: updated.electionId,
      }),
      ip: params.ip,
      userAgent: params.userAgent,
      severity: "INFO",
    });

    return updated;
  }

  /**
   * Step 2 of Dual Control (Independent Second Officer Approval with Step-Up Auth):
   * Strictly enforces approver.id !== intakeOfficerId && approver.id !== voterId.
   * Mints a single-use 256-bit token stored ONLY as its SHA-256 hash.
   */
  static async approveWithDualControl(params: {
    requestId: string;
    approver: User;
    stepUpPassword: string;
    approve: boolean;
    notes: string;
    ip?: string;
    userAgent?: string;
  }): Promise<{
    request: FallbackRequestRecord;
    fallbackToken?: string;
    tokenExpiresAt?: string;
  }> {
    assertFallbackEnabled();

    const allowedRoles = ["Election Officer", "Administrator", "Super Administrator"];
    if (!allowedRoles.includes(params.approver.role)) {
      throw Object.assign(
        new Error("Insufficient role to approve fallback verification."),
        { status: 403, code: "FORBIDDEN_ROLE" },
      );
    }

    const existing = (await Database.getFallbackRequestById(
      params.requestId,
    )) as FallbackRequestRecord | null;
    if (!existing) {
      throw Object.assign(new Error("Fallback verification request not found."), {
        status: 404,
        code: "FALLBACK_NOT_FOUND",
      });
    }
    if (existing.status !== "Pending Second Approval") {
      throw Object.assign(
        new Error(`Fallback request must be in "Pending Second Approval" state (current: "${existing.status}").`),
        { status: 409, code: "INVALID_FALLBACK_STATE" },
      );
    }

    // Dual control separation of duties check
    if (
      params.approver.id === existing.userId ||
      params.approver.id === existing.intakeOfficerId
    ) {
      throw Object.assign(
        new Error(
          "Separation of duties violation: second approval must be performed by an officer distinct from both the voter and the intake officer.",
        ),
        { status: 403, code: "SEPARATION_OF_DUTIES_VIOLATION" },
      );
    }

    // Protected approval requires fresh step-up password check
    await verifyStepUpPassword(params.approver, params.stepUpPassword);

    const now = new Date().toISOString();
    if (!params.approve) {
      const denied: FallbackRequestRecord = {
        ...existing,
        status: "Denied",
        deniedByOfficerId: params.approver.id,
        denialReason: params.notes.trim().slice(0, 500),
        deniedAt: now,
        updatedAt: now,
      };
      await Database.upsertFallbackRequest(denied);
      await AuditService.logSecurityEvent({
        userId: params.approver.id,
        event: "FALLBACK_SECOND_APPROVAL_DENIED",
        details: JSON.stringify({ fallbackRequestId: denied.id }),
        ip: params.ip,
        userAgent: params.userAgent,
        severity: "WARNING",
      });
      return { request: denied };
    }

    const rawToken = `fbk_${crypto.randomBytes(32).toString("hex")}`;
    const tokenHash = sha256Hex(rawToken);
    const tokenExpiresAt = new Date(
      Date.now() + FALLBACK_TOKEN_TTL_MS,
    ).toISOString();

    const approved: FallbackRequestRecord = {
      ...existing,
      status: "Approved",
      approverOfficerId: params.approver.id,
      approvalNotes: params.notes.trim().slice(0, 500),
      approvedAt: now,
      updatedAt: now,
      tokenHash,
      tokenExpiresAt,
      consumedAt: null,
    };

    await Database.upsertFallbackRequest(approved);
    await AuditService.logSecurityEvent({
      userId: params.approver.id,
      event: "FALLBACK_DUAL_CONTROL_APPROVED",
      details: JSON.stringify({
        fallbackRequestId: approved.id,
        electionId: approved.electionId,
        intakeOfficerId: approved.intakeOfficerId,
        approverOfficerId: approved.approverOfficerId,
      }),
      ip: params.ip,
      userAgent: params.userAgent,
      severity: "WARNING",
    });

    return { request: approved, fallbackToken: rawToken, tokenExpiresAt };
  }

  /**
   * Formal voter appeal procedure when a fallback request is denied.
   */
  static async submitAppeal(params: {
    requestId: string;
    voter: User;
    appealReason: string;
    ip?: string;
    userAgent?: string;
  }): Promise<FallbackRequestRecord> {
    assertFallbackEnabled();

    const existing = (await Database.getFallbackRequestById(
      params.requestId,
    )) as FallbackRequestRecord | null;
    if (!existing || existing.userId !== params.voter.id) {
      throw Object.assign(new Error("Fallback request not found."), {
        status: 404,
        code: "FALLBACK_NOT_FOUND",
      });
    }
    if (existing.status !== "Denied") {
      throw Object.assign(
        new Error("Appeals may only be filed for denied fallback verification requests."),
        { status: 409, code: "APPEAL_NOT_ELIGIBLE" },
      );
    }

    const now = new Date().toISOString();
    const updated: FallbackRequestRecord = {
      ...existing,
      status: "Appeal Pending",
      appealReason: params.appealReason.trim().slice(0, 600),
      appealedAt: now,
      updatedAt: now,
    };

    await Database.upsertFallbackRequest(updated);
    await AuditService.logVerificationEvent({
      userId: params.voter.id,
      action: "FALLBACK_APPEAL_SUBMITTED",
      electionId: updated.electionId,
      context: { ip: params.ip, userAgent: params.userAgent },
      metadata: { fallbackRequestId: updated.id },
    });

    return updated;
  }

  /**
   * Independent Appeals Oversight decision (requires step-up auth and an officer
   * completely independent from voter, intake officer, and original denying officer).
   */
  static async decideAppeal(params: {
    requestId: string;
    appealsOfficer: User;
    stepUpPassword: string;
    approve: boolean;
    decisionNotes: string;
    ip?: string;
    userAgent?: string;
  }): Promise<{
    request: FallbackRequestRecord;
    fallbackToken?: string;
    tokenExpiresAt?: string;
  }> {
    assertFallbackEnabled();

    if (!["Super Administrator", "Administrator"].includes(params.appealsOfficer.role)) {
      throw Object.assign(
        new Error("Only independent oversight administrators may decide fallback appeals."),
        { status: 403, code: "FORBIDDEN_ROLE" },
      );
    }

    const existing = (await Database.getFallbackRequestById(
      params.requestId,
    )) as FallbackRequestRecord | null;
    if (!existing) {
      throw Object.assign(new Error("Fallback request not found."), {
        status: 404,
        code: "FALLBACK_NOT_FOUND",
      });
    }
    if (existing.status !== "Appeal Pending") {
      throw Object.assign(
        new Error(`Request is not awaiting appeal decision (status: "${existing.status}").`),
        { status: 409, code: "INVALID_FALLBACK_STATE" },
      );
    }

    const conflictedIds = new Set(
      [
        existing.userId,
        existing.intakeOfficerId,
        existing.deniedByOfficerId,
        existing.approverOfficerId,
      ].filter(Boolean),
    );
    if (conflictedIds.has(params.appealsOfficer.id)) {
      throw Object.assign(
        new Error(
          "Separation of duties violation: appeal must be decided by an independent oversight officer not involved in prior steps.",
        ),
        { status: 403, code: "SEPARATION_OF_DUTIES_VIOLATION" },
      );
    }

    await verifyStepUpPassword(params.appealsOfficer, params.stepUpPassword);

    const now = new Date().toISOString();
    if (!params.approve) {
      const denied: FallbackRequestRecord = {
        ...existing,
        status: "Appeal Denied",
        appealsOfficerId: params.appealsOfficer.id,
        appealDecisionNotes: params.decisionNotes.trim().slice(0, 500),
        appealDecidedAt: now,
        updatedAt: now,
      };
      await Database.upsertFallbackRequest(denied);
      await AuditService.logSecurityEvent({
        userId: params.appealsOfficer.id,
        event: "FALLBACK_APPEAL_DENIED",
        details: JSON.stringify({ fallbackRequestId: denied.id }),
        ip: params.ip,
        userAgent: params.userAgent,
        severity: "WARNING",
      });
      return { request: denied };
    }

    const rawToken = `fbk_${crypto.randomBytes(32).toString("hex")}`;
    const tokenHash = sha256Hex(rawToken);
    const tokenExpiresAt = new Date(
      Date.now() + FALLBACK_TOKEN_TTL_MS,
    ).toISOString();

    const approved: FallbackRequestRecord = {
      ...existing,
      status: "Appeal Approved",
      appealsOfficerId: params.appealsOfficer.id,
      appealDecisionNotes: params.decisionNotes.trim().slice(0, 500),
      appealDecidedAt: now,
      updatedAt: now,
      tokenHash,
      tokenExpiresAt,
      consumedAt: null,
    };

    await Database.upsertFallbackRequest(approved);
    await AuditService.logSecurityEvent({
      userId: params.appealsOfficer.id,
      event: "FALLBACK_APPEAL_APPROVED",
      details: JSON.stringify({
        fallbackRequestId: approved.id,
        electionId: approved.electionId,
      }),
      ip: params.ip,
      userAgent: params.userAgent,
      severity: "WARNING",
    });

    return { request: approved, fallbackToken: rawToken, tokenExpiresAt };
  }

  /**
   * Read-only validation used by verifyFace middleware before vote casting.
   */
  static async findUsableFallbackToken(
    rawToken: string,
    userId: string,
    electionId: string,
  ): Promise<FallbackRequestRecord | null> {
    if (!rawToken || typeof rawToken !== "string" || !rawToken.startsWith("fbk_")) {
      return null;
    }
    const tokenHash = sha256Hex(rawToken);
    const requests = (await Database.getFallbackRequests({
      userId,
      electionId,
    })) as FallbackRequestRecord[];

    const now = Date.now();
    return (
      requests.find((r) => {
        if (r.consumedAt || !r.tokenHash || !r.tokenExpiresAt) return false;
        if (r.status !== "Approved" && r.status !== "Appeal Approved") return false;
        if (new Date(r.tokenExpiresAt).getTime() <= now) return false;
        if (r.tokenHash.length !== tokenHash.length) return false;
        return crypto.timingSafeEqual(
          Buffer.from(r.tokenHash, "utf8"),
          Buffer.from(tokenHash, "utf8"),
        );
      }) || null
    );
  }

  /**
   * Atomically consumes a fallback token on vote submission (single-use; never links voteId).
   */
  static async consumeFallbackTokenAtomic(
    rawToken: string,
    userId: string,
    electionId: string,
  ): Promise<FallbackRequestRecord | null> {
    if (!rawToken || typeof rawToken !== "string" || !rawToken.startsWith("fbk_")) {
      return null;
    }
    const tokenHash = sha256Hex(rawToken);
    return (await Database.consumeFallbackRequestTokenAtomic(
      tokenHash,
      userId,
      electionId,
    )) as FallbackRequestRecord | null;
  }

  static sanitizeForResponse(record: FallbackRequestRecord) {
    const { tokenHash: _th, ...safe } = record;
    return safe;
  }
}
