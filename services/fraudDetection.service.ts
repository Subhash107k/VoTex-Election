import { AuditService } from "./audit.service.js";
import { Database } from "../src/db/dbService.js";

const FAILURE_BURST_WINDOW_MS = 15 * 60 * 1000;
const FAILURE_BURST_THRESHOLD = 5;

export class FraudDetectionService {
  static async checkUserActivity(
    userId: string,
    ip: string,
    _deviceFingerprint?: string,
  ) {
    const user = Database.getUsers().find((u) => u.id === userId);
    if (!user) {
      return {
        isSuspicious: true,
        reason: "Unrecognized user identity.",
      };
    }
    if (user.isSuspended) {
      return {
        isSuspicious: true,
        reason: "Account is suspended pending security review.",
      };
    }

    const recentFailures = await Database.getFailedVerificationCount(
      userId,
      FAILURE_BURST_WINDOW_MS,
    );
    if (recentFailures >= FAILURE_BURST_THRESHOLD) {
      return {
        isSuspicious: true,
        reason: `Detected ${recentFailures} failed verification attempts within 15 minutes from IP ${ip || "unknown"}.`,
      };
    }

    return {
      isSuspicious: false,
      reason: "No suspicious activity detected.",
    };
  }

  static async flagUser(userId: string, data: Record<string, unknown>) {
    return AuditService.logSecurityEvent({
      userId,
      event: "FRAUD_FLAGGED",
      details: JSON.stringify(data),
      severity: "WARNING",
    });
  }
}
