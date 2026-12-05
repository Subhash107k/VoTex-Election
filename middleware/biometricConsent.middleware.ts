import type { Request, Response, NextFunction } from "express";

export function biometricConsent() {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    const explicitHeader = String(req.headers["x-biometric-consent"] || "").toLowerCase();
    const explicitBody = (req.body as any)?.biometricConsent;
    const userHasConsent = Boolean(
      user?.biometricConsentGiven ||
        user?.isProfileComplete ||
        explicitHeader === "true" ||
        explicitBody === true,
    );

    if (!userHasConsent) {
      return res.status(403).json({
        error: "BIOMETRIC_CONSENT_REQUIRED",
        message: "Explicit biometric processing consent is required before proceeding.",
        code: "ERR_BIOMETRIC_CONSENT_REQUIRED",
      });
    }

    (req as any).biometricConsent = true;
    next();
  };
}
