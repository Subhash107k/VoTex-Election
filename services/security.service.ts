import { AuditService } from "./audit.service.js";
import { Database } from "../src/db/dbService.js";

const rateBuckets = new Map<string, number[]>();

const ADMIN_PERMISSIONS = new Set([
  "face_verification:stats",
  "face_verification:batch",
  "audit:read",
]);

export class SecurityService {
  static async checkRateLimit(
    userId: string,
    action: string,
    options: { maxAttempts: number; windowMs: number },
  ) {
    const now = Date.now();
    const key = `${userId}:${action}`;
    const existing = (rateBuckets.get(key) || []).filter(
      (ts) => now - ts < options.windowMs,
    );

    if (existing.length >= options.maxAttempts) {
      const oldest = existing[0] || now;
      const retryAfter = Math.max(
        1,
        Math.ceil((options.windowMs - (now - oldest)) / 1000),
      );
      rateBuckets.set(key, existing);
      return { allowed: false, retryAfter };
    }

    existing.push(now);
    rateBuckets.set(key, existing);
    return { allowed: true, retryAfter: 0 };
  }

  static resetRateLimitsForTests() {
    rateBuckets.clear();
  }

  static async logSecurityViolation(payload: {
    userId: string;
    type: string;
    details: string;
    severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
    context?: {
      requestId?: string;
      ipAddress?: string;
      userAgent?: string;
    };
  }) {
    return AuditService.logSecurityEvent({
      userId: payload.userId,
      event: payload.type,
      details: payload.details,
      ip: payload.context?.ipAddress,
      userAgent: payload.context?.userAgent,
      severity:
        payload.severity === "LOW"
          ? "INFO"
          : payload.severity === "MEDIUM"
            ? "WARNING"
            : "ERROR",
    });
  }

  static async getRecentFailures(
    userId: string,
    _type: string,
    windowMs: number = 24 * 60 * 60 * 1000,
  ) {
    return Database.getFailedVerificationCount(userId, windowMs);
  }

  static async updateVerificationStatus(
    userId: string,
    updates: Record<string, unknown>,
  ) {
    const normalized: Record<string, unknown> = { ...updates };
    if (updates.faceVerifiedAt instanceof Date) {
      normalized.faceVerifiedAt = updates.faceVerifiedAt.toISOString();
    }
    await Database.updateUser(userId, normalized as any);
    return true;
  }

  static async checkPermission(userId: string, permission: string): Promise<boolean> {
    // Raw biometric template export is strictly forbidden for all users
    if (permission === "face_template:read") {
      return false;
    }
    const user = Database.getUsers().find((u) => u.id === userId);
    if (!user || user.isSuspended) return false;
    if (ADMIN_PERMISSIONS.has(permission)) {
      return ["Super Administrator", "Administrator", "Election Officer"].includes(
        user.role,
      );
    }
    return false;
  }
}
