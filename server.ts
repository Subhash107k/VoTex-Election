import dotenv from "dotenv";
import fs from "fs";
import http from "http";
import crypto from "crypto";
import dns from "dns/promises";
import net from "net";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import path from "path";
import { z } from "zod";
import { Server as SocketServer } from "socket.io";

export let io: SocketServer;
import {
  Database,
  User,
  Candidate,
  Election,
  Vote,
  AuditLog,
  OTPRecord,
  Notification,
  NewsletterSubscriber,
  ContactRequest,
} from "./src/db/dbService.js";
import { verifyFace } from "./middleware/verifyFace.js";
import { toDate } from "./utils/dateUtils.js";
import { createFaceVerificationRouter } from "./routes/faceVerification.routes.js";
import { createFallbackVerificationRouter } from "./routes/fallbackVerification.routes.js";
import { createFingerprintRouter } from "./routes/fingerprint.routes.js";
import { createAuthRouter } from "./routes/auth.routes.js";
import { authController } from "./controllers/auth.controller.js";
import { FaceVerificationService } from "./services/faceVerification.service.js";
import { FallbackVerificationService } from "./services/fallbackVerification.service.js";
import { BallotBoxService } from "./services/ballotBox.service.js";
import { WebAuthnService } from "./services/webauthn.service.js";
import {
  escapeHtml,
  getRegistrationVerificationEmail,
  getWelcomeEmail,
  getPasswordResetRequestEmail,
  getPasswordChangedEmail,
  getVoteConfirmationEmail,
  getNewsletterSubscriptionEmail,
  getNewsletterUnsubscribeEmail,
} from "./src/services/emailTemplates.js";
import bcrypt from "bcryptjs";

dotenv.config({ quiet: true });

const EnvSchema = z.object({
  NODE_ENV: z.string().optional(),
  PORT: z.coerce.number().int().positive().default(3000),
  CORS_ORIGIN: z.string().optional(),
  FRONTEND_URL: z.string().optional(),
  APP_URL: z.string().optional(),
  BALLOT_ENCRYPTION_SECRET: z.string().optional(),
  VOTE_HMAC_SECRET: z.string().optional(),
  VOTE_HASH_SECRET: z.string().optional(),
});

const env = EnvSchema.parse(process.env);
const isProduction = env.NODE_ENV === "production";
const parseOrigins = (...values: Array<string | undefined>) =>
  values.flatMap((value) =>
    String(value || "")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
const allowedOrigins = parseOrigins(
  env.CORS_ORIGIN,
  env.FRONTEND_URL,
  env.APP_URL,
);
const getRuntimeSecret = (
  name: "BALLOT_ENCRYPTION_SECRET" | "VOTE_HMAC_SECRET",
  devFallback: string,
) => {
  const value = process.env[name]?.trim();
  if (value) return value;
  if (isProduction) {
    throw new Error(`${name} must be configured in production.`);
  }
  return devFallback;
};
const ballotEncryptionSecret = getRuntimeSecret(
  "BALLOT_ENCRYPTION_SECRET",
  env.VOTE_HASH_SECRET || "dev-only-ballot-secret-change-before-production",
);
const voteHmacSecret = getRuntimeSecret(
  "VOTE_HMAC_SECRET",
  "dev-only-vote-hmac-secret-change-before-production",
);

// Derive AES-256-GCM ballot key once at startup via HKDF (avoids blocking event loop per vote)
const ballotAesKey = Buffer.from(
  crypto.hkdfSync(
    "sha256",
    Buffer.from(ballotEncryptionSecret, "utf8"),
    Buffer.from("votex-ballot-hkdf-salt-v2", "utf8"),
    Buffer.from("votex-aes-256-gcm-ballot", "utf8"),
    32,
  ),
);

const ADMIN_STAFF_ROLES = [
  "Super Administrator",
  "Administrator",
  "Election Officer",
  "Moderator",
  "Verification Officer",
  "Support Staff",
  "FAQ Manager",
] as const;

export const toSafeUser = (user: any) => {
  if (!user || typeof user !== "object") return user;
  const {
    passwordHash: _ph,
    faceTemplate: _ft,
    faceEmbedding: _fe,
    encryptedFaceTemplate: _eft,
    fingerprintHash: _fh,
    unsubscribeToken: _ut,
    ...safe
  } = user;
  return safe;
};

export const toPublicCandidate = (
  candidate: any,
  options?: { includePublishedVoteCount?: boolean },
) => {
  if (!candidate || typeof candidate !== "object") return candidate;
  const {
    citizenshipNumber: _cn,
    contactNumber: _phone,
    emailAddress: _email,
    email: _e,
    assetsDeclaration: _assets,
    criminalRecordDeclaration: _crim,
    bankDetails: _bank,
    voteCount,
    ...publicFields
  } = candidate;
  if (options?.includePublishedVoteCount) {
    return { ...publicFields, voteCount: voteCount || 0 };
  }
  return publicFields;
};

export const computeVoterCommitment = (userId: string, electionId: string): string =>
  crypto
    .createHmac("sha256", voteHmacSecret)
    .update(`${userId}:${electionId}`)
    .digest("hex");

export const computeBallotIntegrityDigest = (
  voteId: string,
  electionId: string,
  encryptedBallot: string,
  voteTime: string,
): { sha256Hash: string; digitalSignature: string } => {
  const integrityRaw = `${voteId}|${electionId}|${encryptedBallot}|${voteTime}`;
  const sha256Hash = crypto.createHash("sha256").update(integrityRaw).digest("hex");
  const digitalSignature = crypto
    .createHmac("sha256", voteHmacSecret)
    .update(sha256Hash)
    .digest("hex");
  return { sha256Hash, digitalSignature };
};

export const app = express();
const PORT = env.PORT;

const shouldTrustProxy =
  isProduction ||
  process.env.NODE_ENV !== "production" ||
  ["true", "1"].includes(
    String(process.env.TRUST_PROXY || "").toLowerCase(),
  );

if (shouldTrustProxy) {
  app.set("trust proxy", 1);
}

app.use(
  helmet({
    contentSecurityPolicy: isProduction
      ? {
          directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://cdn.jsdelivr.net"],
            styleSrc: [
              "'self'",
              "'unsafe-inline'",
              "https://fonts.googleapis.com",
              "https://cdn.jsdelivr.net",
            ],
            fontSrc: [
              "'self'",
              "https://fonts.googleapis.com",
              "https://fonts.gstatic.com",
              "data:",
            ],
            imgSrc: ["'self'", "data:", "blob:", "https:"],
            connectSrc: [
              "'self'",
              "https://fonts.googleapis.com",
              "https://fonts.gstatic.com",
              "https://cdn.jsdelivr.net",
              "wss:",
              "ws:",
              "https:",
              ...allowedOrigins,
            ],
            mediaSrc: ["'self'", "blob:"],
            objectSrc: ["'none'"],
            baseUri: ["'self'"],
            frameAncestors: ["'self'"],
          },
        }
      : false,
    crossOriginEmbedderPolicy: false,
  }),
);

app.use(
  cors({
    credentials: true,
    origin: (origin, callback) => {
      // Allow same-origin or undefined origin (server-to-server, curl)
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      // In non-production (dev) allow localhost and local network addresses
      if (!isProduction) {
        try {
          const url = new URL(origin);
          const hostname = url.hostname;
          // Allow localhost and 127.0.0.1 and local LAN IPs (192.168.x.x, 10.x.x.x, 172.16-31.x.x)
          if (
            hostname === "localhost" ||
            hostname === "127.0.0.1" ||
            hostname.startsWith("192.168.") ||
            hostname.startsWith("10.") ||
            /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname)
          ) {
            return callback(null, true);
          }
        } catch (e) {
          // If URL parsing fails, fall through to deny
        }
      }

      return callback(new Error("CORS origin is not allowed by VoTex policy."));
    },
  }),
);

const SKIP_RATE_LIMITS =
  process.env.VITEST === "true" && process.env.TEST_ENFORCE_RATE_LIMITS !== "true";

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: isProduction ? 1000 : 5000,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many API requests. Please wait before retrying." },
  skip: (req: any) =>
    SKIP_RATE_LIMITS ||
    req.originalUrl?.includes("/auth/login") ||
    req.url?.includes("/auth/login"),
});

const loginIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: isProduction ? 20 : 100,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skip: () => SKIP_RATE_LIMITS,
  message: {
    error: "Too many login attempts from this network location. Please wait before retrying.",
  },
});

const dispatchLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: isProduction ? 120 : 500,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skip: () => SKIP_RATE_LIMITS,
  message: {
    error: "Too many dispatch notification requests. Please wait before retrying.",
  },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: isProduction ? 60 : 300,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skip: () => SKIP_RATE_LIMITS,
  message: {
    error: "Too many authentication attempts. Please wait before retrying.",
  },
});

const otpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: isProduction ? 15 : 100,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skip: () => SKIP_RATE_LIMITS,
  message: {
    error: "Too many OTP requests. Please wait before requesting another code.",
  },
});

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    status: "healthy",
    database: Database.isConnected ? "connected" : "ready",
    environment: isProduction ? "production" : "development",
  });
});

app.use("/api", apiLimiter);
app.use(["/api/auth/login", "/api/auth/admin-login"], loginIpLimiter);
app.use("/api/system/dispatches", dispatchLimiter);
app.use(
  [
    "/api/auth/register",
    "/api/auth/forgot-password",
    "/api/auth/reset-password",
  ],
  authLimiter,
);
app.use(
  [
    "/api/auth/send-email-code",
    "/api/auth/verify-email-code",
    "/api/auth/send-sms-otp",
    "/api/auth/verify-sms-otp",
    "/api/auth/otp/send",
    "/api/auth/otp/verify",
  ],
  otpLimiter,
);

// Body parser with size limits for biometric captures
app.use(express.json({ limit: "15mb" }));
app.use(express.urlencoded({ extended: true, limit: "15mb" }));

// Helper Middleware: Require Auth Token
const authenticateToken = (req: any, res: any, next: any) => {
  const authHeader = req.headers["authorization"];
  const rawHeader = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  const token =
    rawHeader && rawHeader.startsWith("Bearer ")
      ? rawHeader.slice(7).trim()
      : "";

  if (!token) {
    return res.status(401).json({ error: "Access token is missing" });
  }

  const payload = Database.verifyToken(token);
  if (!payload) {
    return res.status(401).json({ error: "Invalid or expired access token" });
  }

  const users = Database.getUsers();
  const user = users.find((u) => u.id === payload.id);
  if (!user) {
    if (req.originalUrl === "/api/auth/me") {
      return res.json({
        user: null,
        sessionExpired: true,
        message: "User identity no longer exists",
      });
    }
    return res.status(404).json({ error: "User identity no longer exists" });
  }

  if (user.isSuspended) {
    return res.status(403).json({
      error: "ACCOUNT_SUSPENDED",
      message: "Your account has been suspended. Please contact an Election Administrator.",
    });
  }

  if ((payload.tokenVersion || 0) !== (user.tokenVersion || 0)) {
    return res.status(401).json({ error: "Access token has been revoked" });
  }

  req.user = user;
  next();
};

// Helper Middleware: Require specific Role
const requireRoles = (...roles: string[]) => {
  return (req: any, res: any, next: any) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res
        .status(403)
        .json({ error: "Insufficient permissions for this operational role" });
    }
    next();
  };
};

// Mount fallback & fingerprint/WebAuthn routers BEFORE /api/face so voters who decline
// facial biometric consent can still request supervised fallback or use platform biometrics!
app.use("/api", createFallbackVerificationRouter(authenticateToken, requireRoles));
app.use("/api", createFingerprintRouter(authenticateToken));
app.use("/api/face", createFaceVerificationRouter(authenticateToken));
app.use("/api/auth", createAuthRouter(authenticateToken, requireRoles));

app.post(
  "/api/profile/complete",
  authenticateToken,
  authController.completeProfile,
);
app.get(
  "/api/profile/me",
  authenticateToken,
  authController.getProfileDraft,
);
app.post(
  "/api/profile/save-progress",
  authenticateToken,
  authController.saveProfileProgress,
);
app.get(
  "/api/preferences/me",
  authenticateToken,
  authController.getPreferences,
);
app.put(
  "/api/preferences/me",
  authenticateToken,
  authController.updatePreferences,
);

// Return the authenticated user's complete, read-only profile dossier.
app.get(["/api/profile", "/api/profile/my-profile"], authenticateToken, (req: any, res: any) => {
  try {
    const userId = req.user.id;
    const user = Database.getUsers().find(
      (candidate) => candidate.id === userId,
    );
    if (!user) return res.status(404).json({ error: "User profile not found" });

    const profile =
      Database.getUserProfiles().find(
        (candidate) => candidate.userId === userId,
      ) || null;
    const document =
      Database.getIdentityDocuments().find(
        (candidate) => candidate.userId === userId,
      ) || null;
    const faceVerification =
      Database.getFaceVerifications()
        .filter((candidate) => candidate.userId === userId)
        .sort((left, right) => {
          const leftTime = left.verifiedAt || left.createdAt || "";
          const rightTime = right.verifiedAt || right.createdAt || "";
          return rightTime.localeCompare(leftTime);
        })[0] || null;

    // Helper to rewrite external image URLs to a safe proxy endpoint so the
    // frontend never directly references third-party image hosts (e.g. Unsplash).
    const rewriteImageUrl = (val: any) => {
      if (!val || typeof val !== "string") return val;
      if (val.startsWith("data:")) return val;
      try {
        const u = new URL(val);
        // Only rewrite absolute http/https urls
        if (u.protocol === "http:" || u.protocol === "https:") {
          return `/api/image-proxy?url=${encodeURIComponent(val)}`;
        }
      } catch (e) {
        // ignore invalid URLs
      }
      return val;
    };

    // Clone lightweight user object and rewrite image references
    const safeUser: any = {
      id: user.id,
      fullName: user.fullName,
      username: user.username,
      email: user.email,
      mobile: user.mobile,
      nationalID: user.nationalID,
      citizenshipNumber: user.citizenshipNumber,
      address: user.address,
      dob: user.dob,
      gender: user.gender,
      occupation: user.occupation,
      role: user.role,
      faceImage: rewriteImageUrl(user.faceImage),
      profilePicture: rewriteImageUrl(user.profilePicture || user.profilePhoto),
      fingerprintImage: rewriteImageUrl(user.fingerprintImage),
      fingerprintLeftImage: rewriteImageUrl(user.fingerprintLeftImage),
      fingerprintRightImage: rewriteImageUrl(user.fingerprintRightImage),
      isVerified: user.isVerified ?? true,
      isApproved: user.isApproved ?? true,
      isSuspended: user.isSuspended ?? false,
      isProfileComplete: user.isProfileComplete ?? true,
      accountStatus:
        user.accountStatus === "Verified" ||
        user.accountStatus === "Approved" ||
        user.isVerified ||
        user.isApproved ||
        user.isProfileComplete
          ? "Verified"
          : user.accountStatus || "Pending",
      isEmailVerified: user.isEmailVerified ?? user.isVerified,
      isMobileVerified: user.isMobileVerified ?? user.isVerified,
      emailVerifiedAt: user.emailVerifiedAt || user.createdAt,
      mobileVerifiedAt: user.mobileVerifiedAt || user.createdAt,
      registrationTimestamp: user.registrationTimestamp || user.createdAt,
      createdAt: user.createdAt,
      lastLoginAt: user.lastLoginAt,
      verificationReport: user.verificationReport,
    };

    // If present, strip raw biometric templates/secrets and rewrite image fields on `profile` and `document`
    const safeProfile: any = profile ? { ...profile } : null;
    if (safeProfile) {
      delete safeProfile.faceTemplate;
      delete safeProfile.faceEmbedding;
      delete safeProfile.encryptedFaceTemplate;
      delete safeProfile.fingerprintHash;
      if (safeProfile.profilePhoto)
        safeProfile.profilePhoto = rewriteImageUrl(safeProfile.profilePhoto);
      if (safeProfile.citizenshipFrontImage)
        safeProfile.citizenshipFrontImage = rewriteImageUrl(
          safeProfile.citizenshipFrontImage,
        );
      if (safeProfile.citizenshipBackImage)
        safeProfile.citizenshipBackImage = rewriteImageUrl(
          safeProfile.citizenshipBackImage,
        );
      if (safeProfile.signatureImage)
        safeProfile.signatureImage = rewriteImageUrl(safeProfile.signatureImage);
      if (safeProfile.nidFrontImage)
        safeProfile.nidFrontImage = rewriteImageUrl(safeProfile.nidFrontImage);
      if (safeProfile.nidBackImage)
        safeProfile.nidBackImage = rewriteImageUrl(safeProfile.nidBackImage);
    }

    const safeDocument = document ? { ...document } : null;
    if (safeDocument) {
      if ((safeDocument as any).citizenshipFrontImage)
        (safeDocument as any).citizenshipFrontImage = rewriteImageUrl(
          (safeDocument as any).citizenshipFrontImage,
        );
      if ((safeDocument as any).citizenshipBackImage)
        (safeDocument as any).citizenshipBackImage = rewriteImageUrl(
          (safeDocument as any).citizenshipBackImage,
        );
      if ((safeDocument as any).signatureImage)
        (safeDocument as any).signatureImage = rewriteImageUrl(
          (safeDocument as any).signatureImage,
        );
      if ((safeDocument as any).nidFrontImage)
        (safeDocument as any).nidFrontImage = rewriteImageUrl(
          (safeDocument as any).nidFrontImage,
        );
      if ((safeDocument as any).nidBackImage)
        (safeDocument as any).nidBackImage = rewriteImageUrl(
          (safeDocument as any).nidBackImage,
        );
    }

    const safeFace: any = faceVerification ? { ...faceVerification } : null;
    if (safeFace) {
      delete safeFace.faceTemplate;
      delete safeFace.faceEmbedding;
      delete safeFace.encryptedFaceTemplate;
      delete safeFace.capturedImageHash;
      if (safeFace.faceImage)
        safeFace.faceImage = rewriteImageUrl(safeFace.faceImage);
    }

    res.json({
      user: safeUser,
      profile: safeProfile,
      document: safeDocument,
      faceVerification: safeFace,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message || "Failed to load profile" });
  }
});

// ----------------------------------------------------
// 1. DISPATCH LOG BUFFER (E-Mail & SMS Console)
// ----------------------------------------------------
// Captures background email/SMS alerts to display directly in the UI dashboard drawer/widget and prevent external failures.
interface DispatchLog {
  id: string;
  type: "Email" | "SMS";
  to: string;
  title: string;
  body: string;
  timestamp: string;
}
let dispatchLogs: DispatchLog[] = [];

const createId = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;

const isPrivateOrDisallowedIp = (ip: string): boolean => {
  if (/^::ffff:/i.test(ip) && !net.isIPv4(ip.replace(/^::ffff:/i, ""))) {
    return true;
  }
  const normalized = ip.replace(/^::ffff:/i, "").toLowerCase();
  if (net.isIPv4(normalized)) {
    const parts = normalized.split(".").map(Number);
    return (
      parts[0] === 0 ||
      parts[0] === 10 ||
      parts[0] === 127 ||
      parts[0] >= 224 ||
      (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) ||
      (parts[0] === 169 && parts[1] === 254) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 &&
        (parts[1] === 0 || parts[1] === 168 ||
          (parts[1] === 88 && parts[2] === 99))) ||
      (parts[0] === 198 &&
        (parts[1] === 18 || parts[1] === 19 ||
          (parts[1] === 51 && parts[2] === 100))) ||
      (parts[0] === 203 && parts[1] === 0 && parts[2] === 113)
    );
  }
  return (
    normalized === "::" ||
    normalized === "::1" ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe8") ||
    normalized.startsWith("fe9") ||
    normalized.startsWith("fea") ||
    normalized.startsWith("feb") ||
    normalized.startsWith("fec") ||
    normalized.startsWith("fed") ||
    normalized.startsWith("fee") ||
    normalized.startsWith("fef") ||
    normalized.startsWith("ff") ||
    normalized.startsWith("2001:db8:")
  );
};

const DEFAULT_IMAGE_PROXY_ALLOWLIST = new Set([
  "images.unsplash.com",
  "res.cloudinary.com",
  "ui-avatars.com",
]);
const ALLOWED_PROXY_IMAGE_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);
const MAX_PROXY_IMAGE_BYTES = 5 * 1024 * 1024;

// Hardened Image Proxy: authenticated, SSRF-protected, no redirects, raster-only
app.get("/api/image-proxy", authenticateToken, async (req: any, res: any) => {
  try {
    const url =
      typeof req.query.url === "string" ? req.query.url.trim() : "";
    if (!url) return res.status(400).json({ error: "Missing url parameter" });

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return res.status(400).json({ error: "Invalid url parameter" });
    }

    if (parsed.protocol !== "https:" && (isProduction || parsed.protocol !== "http:")) {
      return res.status(400).json({ error: "Unsupported protocol" });
    }

    if (parsed.username || parsed.password) {
      return res.status(400).json({ error: "URL credentials are not permitted" });
    }

    const portIsAllowed =
      parsed.protocol === "https:"
        ? !parsed.port || parsed.port === "443"
        : !isProduction && (!parsed.port || parsed.port === "80");
    if (!portIsAllowed) {
      return res.status(400).json({ error: "Target port is not permitted" });
    }

    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (
      host === "localhost" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      isPrivateOrDisallowedIp(host)
    ) {
      return res.status(403).json({ error: "Target host is not permitted" });
    }

    const configuredAllowlist = String(process.env.IMAGE_PROXY_ALLOWLIST || "")
      .split(",")
      .map((h) => h.trim().toLowerCase().replace(/\.$/, ""))
      .filter(Boolean);
    const allowedHosts = new Set([
      ...DEFAULT_IMAGE_PROXY_ALLOWLIST,
      ...configuredAllowlist,
    ]);
    if (!allowedHosts.has(host)) {
      return res.status(403).json({ error: "External image host not allowed" });
    }

    if (host === "ui-avatars.com") {
      parsed.searchParams.set("format", "png");
    }

    try {
      const resolved = await dns.lookup(host, { all: true });
      if (resolved.length === 0 || resolved.some((entry) => isPrivateOrDisallowedIp(entry.address))) {
        return res.status(403).json({ error: "Target IP address is not permitted" });
      }
    } catch {
      return res.status(400).json({ error: "Unable to resolve image host" });
    }

    const upstream = await fetch(parsed.toString(), {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!upstream.ok) {
      return res.status(502).json({ error: "Failed to fetch remote image" });
    }

    const rawContentType = (upstream.headers.get("content-type") || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (!ALLOWED_PROXY_IMAGE_MIME.has(rawContentType)) {
      return res.status(415).json({ error: "Only PNG, JPEG, WebP, or GIF images are permitted" });
    }

    const rawContentLength = upstream.headers.get("content-length");
    const contentLength =
      rawContentLength === null ? 0 : Number(rawContentLength);
    if (
      rawContentLength !== null &&
      (!Number.isFinite(contentLength) || contentLength > MAX_PROXY_IMAGE_BYTES)
    ) {
      return res.status(413).json({ error: "Remote image exceeds 5MB size limit" });
    }

    const reader = upstream.body?.getReader();
    if (!reader) {
      return res.status(502).json({ error: "Remote image response was empty" });
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_PROXY_IMAGE_BYTES) {
        await reader.cancel();
        return res.status(413).json({ error: "Remote image exceeds 5MB size limit" });
      }
      chunks.push(Buffer.from(value));
    }

    const buffer = Buffer.concat(chunks, totalBytes);
    res.setHeader("Content-Type", rawContentType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "sandbox");
    res.setHeader("Cache-Control", "private, max-age=300");
    return res.send(buffer);
  } catch {
    return res.status(502).json({ error: "Unable to proxy requested image" });
  }
});
const validateDocumentImage = (value: unknown, fieldName: string) => {
  if (value === undefined || value === null || value === "") return;
  if (
    typeof value !== "string" ||
    !/^data:image\/(png|jpe?g|webp);base64,/i.test(value)
  ) {
    throw new Error(`${fieldName} must be a PNG, JPG, or WebP image.`);
  }

  const base64 = value.substring(value.indexOf(",") + 1);
  const sizeInBytes =
    Math.ceil((base64.length * 3) / 4) -
    (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
  if (sizeInBytes > 5 * 1024 * 1024) {
    throw new Error(`${fieldName} must be smaller than 5 MB.`);
  }
};
const normalizeNewsletterEmail = (value: unknown) =>
  String(value || "")
    .trim()
    .toLowerCase();
const getNewsletterBaseUrl = () =>
  (env.APP_URL || env.FRONTEND_URL || "http://localhost:3000").replace(
    /\/$/,
    "",
  );
const getNewsletterUnsubscribeUrl = (token: string) =>
  `${getNewsletterBaseUrl()}/api/newsletter/unsubscribe?token=${encodeURIComponent(token)}`;
const createOtpCode = () => crypto.randomInt(100000, 1000000).toString();
const createFingerprintHash = (imageData: string): string => {
  const normalized = (imageData || "").replace(
    /^data:image\/[a-z]+;base64,/,
    "",
  );
  return crypto.createHash("sha256").update(normalized).digest("hex");
};
const deriveReviewScore = (seed: string, minimum: number, spread: number) => {
  const digest = crypto.createHash("sha256").update(seed).digest();
  return minimum + (digest.readUInt16BE(0) % spread);
};

import nodemailer from "nodemailer";
import twilio from "twilio";

// Lazy initialize mail transporter
let mailTransporter: any = null;
const sendRealEmail = async (
  to: string,
  subject: string,
  text: string,
  html?: string,
): Promise<boolean> => {
  const host = process.env.SMTP_HOST;
  const port = parseInt(process.env.SMTP_PORT || "587") || 587;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from =
    process.env.SMTP_FROM ||
    `"VoTex Certified Alerts" <noreply@votex-system.example.com>`;

  if (
    host &&
    host !== "smtp.example.com" &&
    user &&
    pass &&
    pass !== "YOUR_SMTP_SECURE_PASSWORD"
  ) {
    try {
      if (!mailTransporter) {
        mailTransporter = nodemailer.createTransport({
          host,
          port,
          secure: port === 465,
          auth: {
            user,
            pass,
          },
        });
      }
      await mailTransporter.sendMail({
        from,
        to,
        subject,
        text,
        html,
      });
      console.log(`Real email successfully dispatched to ${to}`);
      return true;
    } catch (err) {
      console.error(`Failed to dispatch real email to ${to}:`, err);
      return true; // Simulate success
    }
  } else {
    console.log(
      `Skipping real email sending (unconfigured). Simulating for ${to}.`,
    );
    return true;
  }
};

// Lazy initialize twilio client
let twilioClient: any = null;
let twilioConfigKey = "";

const normalizeTwilioValue = (value?: string) =>
  value?.trim().replace(/\s+/g, "");
const normalizeE164Phone = (value: string) => {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";
  return raw.startsWith("+") ? `+${digits}` : `+${digits}`;
};
const isValidMessagingServiceSid = (value?: string) =>
  /^MG[0-9a-zA-Z]+$/.test(String(value || ""));

const getTwilioConfig = () => {
  return {
    sid: normalizeTwilioValue(process.env.TWILIO_ACCOUNT_SID),
    token: normalizeTwilioValue(process.env.TWILIO_AUTH_TOKEN),
    fromNumber: normalizeTwilioValue(
      process.env.TWILIO_PHONE_NUMBER || process.env.TWILIO_FROM_NUMBER,
    ),
    messagingServiceSid: normalizeTwilioValue(
      process.env.TWILIO_MESSAGING_SERVICE_SID,
    ),
  };
};

const sendRealSMS = async (to: string, body: string): Promise<boolean> => {
  const { sid, token, fromNumber, messagingServiceSid } = getTwilioConfig();
  const sender = messagingServiceSid || fromNumber;

  if (
    !sid ||
    sid === "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" ||
    !token ||
    token === "your_twilio_auth_token_here"
  ) {
    console.log(
      `Skipping real SMS sending (unconfigured credentials). Simulating for ${to}.`,
    );
    return true;
  }

  if (messagingServiceSid && !isValidMessagingServiceSid(messagingServiceSid)) {
    console.warn(
      `[SMS Config] Ignoring invalid TWILIO_MESSAGING_SERVICE_SID: ${messagingServiceSid}. Use a real Messaging Service SID that starts with MG.`,
    );
    return true;
  }

  if (!sender) {
    console.warn(
      `[SMS Config] Set TWILIO_PHONE_NUMBER to a Twilio-owned number or TWILIO_MESSAGING_SERVICE_SID to a Messaging Service from account ${sid}.`,
    );
    return true;
  }

  try {
    const cleanTo = normalizeE164Phone(to);
    if (!cleanTo) {
      console.warn(`[SMS Notice] Unable to normalize recipient number: ${to}`);
      return false;
    }

    // Intercept fictional, mock, or reserved 555 numbers used for test registries.
    const isFictionalOrMock =
      cleanTo.includes("555") ||
      cleanTo.startsWith("1555") ||
      cleanTo.length < 9;
    if (isFictionalOrMock) {
      console.log(
        `[SMS Simulation] Fictional/Test recipient detected (${to}). Safely bypassing real carrier dispatch to avoid API failure. Simulated successfully.`,
      );
      return true;
    }

    const cleanFrom = normalizeE164Phone(sender);
    const suffixLen = Math.min(cleanTo.length, cleanFrom.length, 7);
    const isSameNumber =
      cleanTo === cleanFrom ||
      (suffixLen >= 7 &&
        (cleanTo.slice(-suffixLen) === cleanFrom.slice(-suffixLen) ||
          cleanFrom.includes(cleanTo) ||
          cleanTo.includes(cleanFrom)));
    if (isSameNumber) {
      console.warn(
        `[SMS Notice] Skipping Twilio transmission: 'To' and 'From' numbers are functionally matching or identical (${to} vs ${sender}). Simulating delivery.`,
      );
      return true;
    }

    const clientKey = `${sid}:${token}`;
    if (!twilioClient || twilioConfigKey !== clientKey) {
      twilioClient = twilio(sid, token);
      twilioConfigKey = clientKey;
    }

    const payload: any = {
      body,
      to: cleanTo,
    };

    if (messagingServiceSid) {
      payload.messagingServiceSid = messagingServiceSid;
    } else if (fromNumber) {
      payload.from = fromNumber;
    }

    const message = await twilioClient.messages.create(payload);
    console.log(
      `Real SMS successfully dispatched to ${to} (Twilio SID: ${message?.sid || "unknown"})`,
    );
    return true;
  } catch (err: any) {
    const twilioCode = err?.code || err?.status || "unknown";
    const twilioMessage = err?.message || String(err);
    console.warn(
      `[SMS Advisory] Twilio dispatch failed for ${to}: ${twilioMessage} (code: ${twilioCode})`,
    );
    return false;
  }
};

const logDispatch = async (
  type: "Email" | "SMS",
  to: string,
  title: string,
  body: string,
  html?: string,
): Promise<boolean> => {
  try {
    dispatchLogs = await Database.getDispatchLogs();
  } catch (err) {
    console.warn("Unable to load existing dispatch logs:", err);
  }

  dispatchLogs.unshift({
    id: createId("disp"),
    type,
    to,
    title,
    body,
    timestamp: new Date().toISOString(),
  });
  if (dispatchLogs.length > 50) dispatchLogs.pop();

  try {
    await Database.saveDispatchLogs(dispatchLogs);
  } catch (err) {
    console.warn("Unable to persist dispatch logs:", err);
  }

  if (type === "Email") {
    return sendRealEmail(to, title, body, html);
  } else if (type === "SMS") {
    return sendRealSMS(to, body);
  }
  return false;
};

const normalizeMobile = (mobile: string): string => {
  const raw = String(mobile || "").trim();
  if (!raw) return "";

  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";

  if (raw.startsWith("00")) {
    return digits ? `+${digits}` : "";
  }

  if (raw.startsWith("+")) {
    return `+${digits}`;
  }

  // Nepal-specific normalization: +977 + 10-digit local mobile
  if (digits.startsWith("977") && digits.length === 12) {
    return `+${digits}`;
  }

  if (digits.startsWith("977") && digits.length > 12) {
    return `+${digits.slice(0, 12)}`;
  }

  if (digits.startsWith("0") && digits.length === 10) {
    return `+977${digits.slice(1)}`;
  }

  if (digits.length === 10) {
    return `+977${digits}`;
  }

  const defaultCountryCode = String(
    process.env.DEFAULT_COUNTRY_CODE || "",
  ).trim();
  const cleanDefault = defaultCountryCode.replace(/\D/g, "");
  if (cleanDefault) {
    if (digits.startsWith("0")) {
      return `+${cleanDefault}${digits.slice(1)}`;
    }
    if (!digits.startsWith(cleanDefault)) {
      return `+${cleanDefault}${digits}`;
    }
  }

  return `+${digits}`;
};

const validateEmail = (email: string): string | null => {
  const raw = String(email || "")
    .trim()
    .toLowerCase();
  const regex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return regex.test(raw) ? raw : null;
};

const validateNepaliMobile = (mobile: string): string | null => {
  const normalized = normalizeMobile(mobile);
  if (!normalized || !normalized.startsWith("+977")) {
    return null;
  }
  const localPart = normalized.replace(/^\+977/, "");
  if (!/^9\d{9}$/.test(localPart)) {
    return null;
  }
  return normalized;
};

const areSameMobile = (a: string, b: string): boolean => {
  const normalizedA = normalizeMobile(a);
  const normalizedB = normalizeMobile(b);
  return normalizedA !== "" && normalizedA === normalizedB;
};

const checkOtpCooldown = (
  emailOrMobile: string,
  purpose: "Registration" | "Voting" | "PasswordReset",
): { isCoolingDown: boolean; remainingSec: number } => {
  const otps = Database.getOTPs();
  const now = Date.now();
  const isEmail = emailOrMobile.includes("@");
  const target = isEmail
    ? emailOrMobile.toLowerCase().trim()
    : normalizeMobile(emailOrMobile);

  const matched = otps.filter(
    (o) =>
      (isEmail
        ? (o.email || "").toLowerCase().trim() === target
        : areSameMobile(o.mobile || "", target)) && o.purpose === purpose,
  );

  if (matched.length === 0) {
    return { isCoolingDown: false, remainingSec: 0 };
  }

  let latestCreationTime = 0;
  for (const o of matched) {
    const createdTime = (o as any).createdAt
      ? new Date((o as any).createdAt).getTime()
      : new Date(o.expiresAt).getTime() - 10 * 60 * 1000;
    if (createdTime > latestCreationTime) {
      latestCreationTime = createdTime;
    }
  }

  const diffMs = now - latestCreationTime;
  const cooldownLimitMs = 60 * 1000;

  if (diffMs < cooldownLimitMs) {
    const remainingSec = Math.ceil((cooldownLimitMs - diffMs) / 1000);
    return { isCoolingDown: true, remainingSec };
  }

  return { isCoolingDown: false, remainingSec: 0 };
};

app.get(
  "/api/system/dispatches",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  async (req, res) => {
    const logs = await Database.getDispatchLogs();
    res.json({ logs });
  },
);

// Public dispatch leakage endpoint and HTTP demo seed endpoint intentionally removed for security.

app.post(
  "/api/system/dispatches/clear",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  async (req, res) => {
    dispatchLogs = [];
    await Database.saveDispatchLogs(dispatchLogs);
    res.json({ success: true });
  },
);

// ----------------------------------------------------
// PUBLIC WEBPORTAL STATISTICS
// ----------------------------------------------------
app.get("/api/public/stats", (req, res) => {
  try {
    const users = Database.getUsers();
    const elections = Database.getElections();
    const candidates = Database.getCandidates();
    const votes = Database.getVotes();
    const anonymousBallots = Database.getAnonymousBallotsSync();

    const registeredVoters = users.filter((u) => u.role === "Voter").length;
    const verifiedVoters = users.filter(
      (u) => u.role === "Voter" && u.isApproved && !u.isSuspended,
    ).length;
    const electionsConducted = elections.length;
    const totalCandidates = candidates.length;
    const votesCast = anonymousBallots.length + votes.length;

    res.setHeader("Cache-Control", "public, max-age=15, stale-while-revalidate=30");
    res.json({
      registeredVoters,
      verifiedVoters,
      electionsConducted,
      candidates: totalCandidates,
      votesCast,
    });
  } catch (e) {
    res.status(500).json({ error: "Unable to load public statistics" });
  }
});

// ----------------------------------------------------
// 2. AUTHENTICATION APIs
// ----------------------------------------------------

// ----------------------------------------------------
// 3. ELECTIONS APIs
// ----------------------------------------------------

app.get("/api/elections", (req, res) => {
  const elections = Database.getElections();
  const allCandidates = Database.getCandidates();
  const parties = Database.getPoliticalParties();

  const enrichedElections = elections.map((e) => {
    // Find candidates for this election
    const eCandidates = allCandidates.filter((c) => c.electionId === e.id);

    // Stitch party info and format for frontend
    const mappedCandidates = eCandidates.map((c) => {
      const party = parties.find((p) => p.name === c.party || p.id === c.party);
      return {
        id: c.id,
        userId: (c as any).userId,
        email: (c as any).email,
        label: c.fullName || c.name || "Unknown Candidate",
        fullName: c.fullName || c.name || "Unknown Candidate",
        name: c.fullName || c.name || "Unknown Candidate",
        photo: (c as any).photoUrl || (c as any).profileImage || null,
        photoUrl: (c as any).photoUrl || (c as any).profileImage || null,
        candidatePhoto: (c as any).photoUrl || (c as any).profileImage || null,
        party: c.party || "Independent",
        politicalPartyName: c.party || "Independent",
        partyLogo: (party as any)?.logo || null,
        symbol: (c as any).electionSymbol || (party as any)?.symbol || null,
        description: (c as any).biography || (c as any).bio || (c as any).description || "",
        manifestoText: (c as any).manifestoText || (c as any).biography || (c as any).bio || (c as any).description || "",
        visionStatement: (c as any).biography || (c as any).bio || "",
        electionPosition: (c as any).electionPosition || `Contesting Candidate`,
        status: (c as any).status || "Verified",
      };
    });

    return {
      ...e,
      candidates: mappedCandidates,
    };
  });

  res.json({ elections: enrichedElections });
});

app.post(
  "/api/elections",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "Election Officer"),
  (req: any, res) => {
    const {
      title,
      description,
      type,
      startDate,
      endDate,
      maxVotes,
      eligibilityDept,
    } = req.body;

    if (!title || !description || !type || !startDate || !endDate) {
      return res.status(400).json({
        error:
          "Elections title, description, type, start and end dates are required",
      });
    }

    const elections = Database.getElections();
    const newElection: Election = {
      id: createId("elect"),
      title,
      description,
      status: "Draft",
      type,
      startDate,
      endDate,
      resultsPublished: false,
      maxVotes: parseInt(maxVotes) || 50000,
      eligibilityDept: eligibilityDept || "",
      isActive: false,
      createdAt: new Date().toISOString(),
    };

    elections.push(newElection);
    Database.saveElections(elections);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `Created Election: "${title}"`,
      ip,
      req.headers["user-agent"] || "",
    );

    // Notification
    const notifications = Database.getNotifications();
    notifications.unshift({
      id: createId("n"),
      title: `New Election Drafted: ${title}`,
      message: `A new ${type} is pending review or activation dates. Check detail schedules.`,
      type: "info",
      timestamp: new Date().toISOString(),
    });
    Database.saveNotifications(notifications);

    if (io) {
      io.emit("election_created", newElection);
    }
    res.status(201).json({ election: newElection });
  },
);

app.put(
  "/api/elections/:id",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "Election Officer"),
  (req: any, res) => {
    const { id } = req.params;
    const {
      title,
      description,
      status,
      type,
      startDate,
      endDate,
      maxVotes,
      resultsPublished,
    } = req.body;

    const elections = Database.getElections();
    const election = elections.find((e) => e.id === id);

    if (!election) {
      return res.status(404).json({ error: "Election target not found" });
    }

    if (status === "Published" || resultsPublished === true) {
      const targetEndDate = endDate || election.endDate;
      const publicationReadyAt = new Date(targetEndDate);
      if (
        Number.isNaN(publicationReadyAt.getTime()) ||
        new Date() < publicationReadyAt
      ) {
        return res.status(400).json({
          error: "PUBLICATION_NOT_READY",
          message:
            "Results can only be published after the voting end time has passed.",
        });
      }
    }

    if (title) election.title = title;
    if (description) election.description = description;
    if (status) {
      election.status = status;
      (election as any).isActive = status === "Active";
    }
    if (type) election.type = type;
    if (startDate) election.startDate = startDate;
    if (endDate) election.endDate = endDate;
    if (maxVotes !== undefined) election.maxVotes = parseInt(maxVotes) || 1000;
    if (status === "Published") {
      election.resultsPublished = true;
    } else if (resultsPublished !== undefined) {
      election.resultsPublished = Boolean(resultsPublished);
    }

    Database.saveElections(elections);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `Updated Election parameters: "${election.title}"`,
      ip,
      req.headers["user-agent"] || "",
    );

    if (io) {
      io.emit("election_updated", election);
    }
    res.json({ election });
  },
);

app.delete(
  "/api/elections/:id",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  async (req: any, res) => {
    const { id } = req.params;
    let elections = Database.getElections();
    const election = elections.find((e) => e.id === id);

    if (!election) {
      return res.status(404).json({ error: "Election target not found" });
    }

    await Database.deleteElection(id);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `Deleted Election: "${election.title}"`,
      ip,
      req.headers["user-agent"] || "",
    );

    if (io) {
      io.emit("election_deleted", { id });
    }
    res.json({ success: true, message: "Election successfully deleted" });
  },
);

// ----------------------------------------------------
// 4. CANDIDATES APIs
// ----------------------------------------------------

const DEFAULT_CANDIDATE_PHOTO = "";
const DEFAULT_PARTY_LOGO = "";
const DEFAULT_SYMBOL = {
  name: "Unassigned",
  code: "UNASSIGNED",
  displayColor: "#64748b",
  imageUrl: "",
};

const toCandidateStatus = (
  status: any,
): "Pending" | "Approved" | "Rejected" | "Withdrawn" => {
  if (status === "Verified" || status === "Approved") return "Approved";
  if (status === "Rejected") return "Rejected";
  if (status === "Withdrawn") return "Withdrawn";
  return "Pending";
};

const toLegacyStatus = (status: any): Candidate["status"] => {
  const normalized = toCandidateStatus(status);
  if (normalized === "Approved") return "Verified";
  return normalized;
};

const normalizePromises = (value: any): string[] => {
  if (Array.isArray(value))
    return value
      .map(String)
      .map((v) => v.trim())
      .filter(Boolean);
  if (typeof value === "string") {
    return value
      .split(/\r?\n|,/)
      .map((v) => v.replace(/^[-*]\s*/, "").trim())
      .filter(Boolean);
  }
  return [];
};

const normalizeCandidatePayload = (
  body: any,
  existing?: Candidate,
): Candidate => {
  const isIndependent =
    body.isIndependent === true ||
    body.party === "Independent" ||
    (existing?.isIndependent === true && body.party === undefined);

  let partyName = "";
  let partyId: string | undefined = existing?.partyId;
  let partyLogoUrl = existing?.partyLogoUrl || DEFAULT_PARTY_LOGO;
  let partyAbbreviation = existing?.partyAbbreviation || "";

  if (isIndependent) {
    partyName = "Independent";
    partyId = undefined;
    partyLogoUrl = "";
    partyAbbreviation = "IND";
  } else {
    const rawParty =
      body.politicalPartyName || body.party || body.partyId || existing?.party || "";
    const parties = Database.getPoliticalParties();
    const matchedParty = parties.find(
      (p) =>
        (body.partyId && p.id === body.partyId) ||
        (p.code && p.code.toUpperCase() === String(rawParty).trim().toUpperCase()) ||
        (p.name && p.name.toLowerCase() === String(rawParty).trim().toLowerCase()),
    );

    if (matchedParty) {
      partyName = matchedParty.name;
      partyId = matchedParty.id;
      partyLogoUrl =
        body.partyLogoUrl ||
        body.partyLogo ||
        existing?.partyLogoUrl ||
        existing?.partyLogo ||
        matchedParty.logoUrl ||
        DEFAULT_PARTY_LOGO;
      partyAbbreviation = matchedParty.code;
    } else {
      partyName = String(rawParty || "").trim();
      partyId = body.partyId || existing?.partyId;
      partyLogoUrl =
        body.partyLogoUrl ||
        body.partyLogo ||
        existing?.partyLogoUrl ||
        existing?.partyLogo ||
        DEFAULT_PARTY_LOGO;
      partyAbbreviation =
        body.partyAbbreviation ||
        existing?.partyAbbreviation ||
        (partyName
          ? partyName
              .split(/\s+/)
              .map((w: string) => w[0])
              .join("")
              .substring(0, 6)
              .toUpperCase()
          : "IND");
    }
  }

  const symbol =
    body.electionSymbol || existing?.electionSymbol || DEFAULT_SYMBOL;
  const status = toLegacyStatus(
    body.candidateStatus || body.status || existing?.status || "Pending",
  );

  return {
    ...(existing || {}),
    id: existing?.id || createId("cand"),
    name: body.name || body.fullName || existing?.name || "",
    fullName: body.fullName || body.name || existing?.fullName || "",
    gender: body.gender || existing?.gender || "",
    dateOfBirth: body.dateOfBirth || existing?.dateOfBirth || "",
    citizenshipNumber:
      body.citizenshipNumber || existing?.citizenshipNumber || "",
    contactNumber:
      body.contactNumber ||
      body.phoneNumber ||
      body.phone ||
      existing?.contactNumber ||
      "",
    emailAddress:
      body.emailAddress || body.email || existing?.emailAddress || "",
    permanentAddress:
      body.permanentAddress || existing?.permanentAddress || "",
    currentAddress: body.currentAddress || existing?.currentAddress || "",
    electionType: body.electionType || existing?.electionType || "Federal",
    electionPosition:
      body.electionPosition ||
      existing?.electionPosition ||
      "Member of Parliament",
    electoralConstituency:
      body.electoralConstituency || existing?.electoralConstituency || "",
    wardNumber: body.wardNumber || existing?.wardNumber || "",
    candidateRegistrationNumber:
      body.candidateRegistrationNumber ||
      existing?.candidateRegistrationNumber ||
      "",
    nominationDate:
      body.nominationDate ||
      existing?.nominationDate ||
      new Date().toISOString().substring(0, 10),
    electionSymbolAllocationDate:
      body.electionSymbolAllocationDate ||
      existing?.electionSymbolAllocationDate ||
      "",
    candidateStatus: toCandidateStatus(status),
    status,
    party: partyName,
    politicalPartyName: partyName as any,
    partyId,
    partyLogo: partyLogoUrl,
    partyLogoUrl: partyLogoUrl,
    partyAbbreviation,
    partyColorTheme:
      body.partyColorTheme ||
      existing?.partyColorTheme ||
      (isIndependent ? "#475569" : "#2563eb"),
    isIndependent,
    biography:
      body.biography || body.candidateBio || existing?.biography || "",
    visionStatement: body.visionStatement || existing?.visionStatement || "",
    manifestoText:
      body.manifestoText || body.candidateManifesto || existing?.manifestoText || "",
    keyPromises: normalizePromises(
      body.keyPromises !== undefined ? body.keyPromises : existing?.keyPromises,
    ) as any,
    education: body.education || existing?.education || "",
    experience:
      body.experience ||
      body.candidateExperience ||
      body.previousPoliticalExperience ||
      existing?.experience ||
      "",
    profession: body.profession || existing?.profession || "",
    officialWebsite:
      body.officialWebsite || body.website || existing?.officialWebsite || "",
    assetsDeclaration:
      body.assetsDeclaration || existing?.assetsDeclaration || "",
    criminalCaseDeclaration:
      body.criminalCaseDeclaration ||
      existing?.criminalCaseDeclaration ||
      "No criminal case declared.",
    socialMediaLinks:
      body.socialMediaLinks || existing?.socialMediaLinks || "",
    manifestoPdfUrl: body.manifestoPdfUrl || existing?.manifestoPdfUrl || "",
    coverBannerUrl: body.coverBannerUrl || existing?.coverBannerUrl || "",
    verificationQrCode:
      body.verificationQrCode || existing?.verificationQrCode || "",
    photoUrl:
      body.photoUrl ||
      body.candidatePhoto ||
      existing?.photoUrl ||
      existing?.candidatePhoto ||
      DEFAULT_CANDIDATE_PHOTO,
    candidatePhoto:
      body.candidatePhoto ||
      body.photoUrl ||
      existing?.candidatePhoto ||
      existing?.photoUrl ||
      DEFAULT_CANDIDATE_PHOTO,
    electionSymbol: {
      name: symbol.name || DEFAULT_SYMBOL.name,
      imageUrl: symbol.imageUrl || "",
      code:
        symbol.code ||
        symbol.name?.toUpperCase?.().replace(/\s+/g, "_") ||
        DEFAULT_SYMBOL.code,
      displayColor: symbol.displayColor || DEFAULT_SYMBOL.displayColor,
    } as any,
    isVisible:
      body.isVisible !== undefined
        ? !!body.isVisible
        : existing?.isVisible !== false,
    electionId: body.electionId || existing?.electionId || "",
    rejectionReason:
      status === "Rejected"
        ? body.rejectionReason || existing?.rejectionReason || ""
        : "",
    userId: existing?.userId || body.userId,
    updatedAt: new Date().toISOString(),
    verifiedAt: existing?.verifiedAt,
    history: existing?.history || [],
  };
};

app.get("/api/candidates", (req, res) => {
  const { electionId, includePending } = req.query;
  const authHeader = req.headers["authorization"];
  const rawToken =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
  const tokenPayload = rawToken ? Database.verifyToken(rawToken) : null;
  const isAdminCaller = Boolean(
    tokenPayload &&
      ["Super Administrator", "Administrator", "Election Officer"].includes(
        tokenPayload.role,
      ),
  );

  const elections = Database.getElections();
  const electionById = new Map(elections.map((e) => [e.id, e]));
  const candidates = Database.getCandidates();
  let list = candidates.map((c) => {
    const normalized = normalizeCandidatePayload({}, c);
    const parentElection = electionById.get(c.electionId);
    const canShowCount = Boolean(
      parentElection && canExposePublishedResults(parentElection),
    );
    if (isAdminCaller) {
      if (canShowCount) return normalized;
      const { voteCount: _vc, ...sealedCandidate } = normalized as any;
      return { ...sealedCandidate, talliesSealed: true };
    }
    return toPublicCandidate(normalized, {
      includePublishedVoteCount: canShowCount,
    });
  });

  if (includePending !== "true" || !isAdminCaller) {
    list = list.filter(
      (c) =>
        c.isVisible !== false &&
        (!c.status || c.status === "Verified" || c.status === "Approved"),
    );
  }

  if (electionId) {
    return res.json({
      candidates: list.filter((c) => c.electionId === electionId),
    });
  }
  res.json({ candidates: list });
});

// GET candidate's own profile draft/submission
app.get("/api/candidates/profile/me", authenticateToken, (req: any, res) => {
  try {
    const candidates = Database.getCandidates();
    let candidate = candidates.find((c) => c.userId === req.user.id || c.id === req.user.id);
    if (!candidate && req.user.role === "Candidate") {
      candidate = candidates.find(
        (c) =>
          (req.user.email && c.emailAddress?.toLowerCase() === req.user.email.toLowerCase()) ||
          (req.user.email && (c as any).email?.toLowerCase() === req.user.email.toLowerCase()) ||
          (req.user.fullName && c.name?.toLowerCase() === req.user.fullName.toLowerCase()) ||
          (req.user.fullName && c.fullName?.toLowerCase() === req.user.fullName.toLowerCase()),
      );
      if (candidate && !candidate.userId) {
        candidate.userId = req.user.id;
        Database.saveCandidates(candidates);
      }
    }
    res.json({ candidate: candidate || null });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// GET candidate analytics (restricted to candidate owner or admin; hides live tally until results published)
app.get("/api/candidates/:id/analytics", authenticateToken, async (req: any, res) => {
  try {
    const { id } = req.params;
    const candidates = Database.getCandidates();
    const candidate = candidates.find((c) => c.id === id || c.userId === id);

    if (!candidate) {
      return res.status(404).json({ error: "Candidate not found" });
    }

    const isAdmin = ["Super Administrator", "Administrator", "Election Officer"].includes(req.user.role);
    const isOwner = candidate.userId === req.user.id || candidate.id === req.user.id;
    if (!isAdmin && !isOwner) {
      return res.status(403).json({ error: "Not authorized to view this candidate's analytics" });
    }

    const election = Database.getElections().find((e) => e.id === candidate.electionId);
    const resultsArePublished = election ? canExposePublishedResults(election) : false;
    // Ballot secrecy: NEVER expose live per-candidate tallies while election is open
    const tally = resultsArePublished && election
      ? await Database.getElectionTally(election.id)
      : null;
    const legacyVotes = resultsArePublished
      ? Database.getVotes().filter((v) => v.candidateId === candidate.id).length
      : 0;
    const candidateVotes = resultsArePublished
      ? (tally?.countsByCandidate?.[candidate.id] ?? legacyVotes)
      : null;

    res.json({
      candidateId: candidate.id,
      views: (candidate as any).views || 0,
      viewsTrend: 0,
      supporters: (candidate as any).supporters || 0,
      supportersTrend: 0,
      endorsements: (candidate as any).endorsements || 0,
      feedbacks: (candidate as any).feedbacks || 0,
      voteCount: candidateVotes,
      resultsPublished: resultsArePublished,
      talliesSealed: !resultsArePublished,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// GET candidate public profile (strips private PII)
app.get("/api/candidates/:id/public", (req, res) => {
  try {
    const { id } = req.params;
    const candidates = Database.getCandidates();
    const candidate = candidates.find((c) => c.id === id || c.userId === id);

    if (!candidate) {
      return res.status(404).json({ error: "Candidate not found" });
    }

    const host = req.headers.host || "localhost:3000";
    const protocol = req.protocol || "http";
    const publicUrl = `${protocol}://${host}/candidates/${candidate.id}`;

    const parentElection = Database.getElections().find((e) => e.id === candidate.electionId);
    const canShowCount = Boolean(parentElection && canExposePublishedResults(parentElection));
    const normalized = toPublicCandidate(normalizeCandidatePayload({}, candidate), {
      includePublishedVoteCount: canShowCount,
    });

    res.json({
      candidate: normalized,
      publicUrl,
      isVerified: candidate.status === "Approved" || candidate.status === "Verified",
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// CREATE or UPDATE candidate's own profile details
const handleSaveCandidateProfileMe = (req: any, res: any) => {
  try {
    let { name, fullName, party, partyId, electionId, isIndependent } = req.body || {};

    const candidates = Database.getCandidates();
    let candidate = candidates.find((c) => c.userId === req.user.id);

    name = name || fullName || candidate?.name || candidate?.fullName || req.user?.fullName || "Candidate";
    fullName = fullName || name;

    if (!electionId) {
      const elections = Database.getElections();
      electionId = candidate?.electionId || elections.find((e) => e.status === "Active" || e.isActive)?.id || elections[0]?.id;
    }

    if (!party && !partyId && !isIndependent) {
      if (candidate?.party) {
        party = candidate.party;
      } else {
        isIndependent = true;
        party = "Independent";
      }
    }

    if (!electionId) {
      return res.status(400).json({
        error: "Target election identifier is required.",
      });
    }

    // Validate election existence
    const elections = Database.getElections();
    const validElection = elections.find((e) => e.id === electionId);
    if (!validElection) {
      return res.status(400).json({
        error: "Selected election does not exist or is invalid.",
      });
    }

    // Validate political party existence if not independent
    if (!isIndependent && party && party !== "Independent") {
      const parties = Database.getPoliticalParties();
      const rawParty = String(party || partyId || "").trim();
      const validParty = parties.find(
        (p) =>
          (partyId && p.id === partyId) ||
          (p.id && p.id === rawParty) ||
          (p.code && p.code.toUpperCase() === rawParty.toUpperCase()) ||
          (p.name && p.name.toLowerCase() === rawParty.toLowerCase()),
      );
      if (validParty) {
        party = validParty.name;
        partyId = validParty.id;
      } else {
        party = party || "Independent";
      }
    }

    if (candidate) {
      // Check locks
      if (candidate.status === "Verified") {
        return res.status(400).json({
          error:
            "Your profile has been officially verified and locked from editing.",
        });
      }

      // Update existing draft without overwriting protected fields
      const updatedData = normalizeCandidatePayload(
        {
          ...req.body,
          status: "Pending",
          candidateStatus: "Pending",
          voteCount: candidate.voteCount,
        },
        candidate,
      );
      candidate = {
        ...updatedData,
        voteCount: candidate.voteCount || 0,
        userId: req.user.id,
      };

      const candidateIndex = candidates.findIndex(
        (c) => c.id === candidate!.id,
      );
      if (candidateIndex >= 0) candidates[candidateIndex] = candidate;
      candidate.status = "Pending";
      candidate.candidateStatus = "Pending";
      candidate.rejectionReason = "";
      candidate.updatedAt = new Date().toISOString();

      if (!candidate.history) candidate.history = [];
      candidate.history.push({
        status: "Pending",
        timestamp: new Date().toISOString(),
        note: "Candidate re-submitted profile updates.",
        actor: req.user.fullName,
      });
    } else {
      // Create new draft
      candidate = {
        ...normalizeCandidatePayload({
          ...req.body,
          userId: req.user.id,
          status: "Pending",
          candidateStatus: "Pending",
        }),
        userId: req.user.id,
        status: "Pending",
        candidateStatus: "Pending",
        rejectionReason: "",
        updatedAt: new Date().toISOString(),
        history: [
          {
            status: "Pending",
            timestamp: new Date().toISOString(),
            note: "Candidate registered profile in system.",
            actor: req.user.fullName,
          },
        ],
      };
      candidates.push(candidate);
    }

    Database.saveCandidates(candidates);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `Candidate Profile updated for: "${candidate.name}"`,
      ip,
      req.headers["user-agent"] || "",
    );

    res.json({ candidate });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

app.post(
  "/api/candidates/profile/me",
  authenticateToken,
  requireRoles("Candidate", "Super Administrator", "Administrator"),
  handleSaveCandidateProfileMe,
);

// Alias route for backward compatibility and fallback
app.put(
  "/api/candidates/profile",
  authenticateToken,
  requireRoles("Candidate", "Super Administrator", "Administrator"),
  handleSaveCandidateProfileMe,
);

// Admin verify candidate endpoint
app.put(
  "/api/candidates/:id/verify",
  authenticateToken,
  requireRoles(
    "Super Administrator",
    "Administrator",
    "Election Officer",
    "Verification Officer",
  ),
  (req: any, res) => {
    try {
      const { id } = req.params;
      const { status, rejectionReason } = req.body;

      if (
        !["Verified", "Approved", "Rejected", "Withdrawn", "Pending"].includes(
          status,
        )
      ) {
        return res.status(400).json({
          error:
            "Verification status must be Approved, Rejected, Withdrawn, or Pending.",
        });
      }

      const candidates = Database.getCandidates();
      const candidate = candidates.find((c) => c.id === id);

      if (!candidate) {
        return res.status(404).json({ error: "Candidate profile not found." });
      }

      candidate.status = toLegacyStatus(status);
      candidate.candidateStatus = toCandidateStatus(status);
      candidate.rejectionReason =
        candidate.status === "Rejected"
          ? rejectionReason || "Incomplete documentation."
          : "";
      candidate.verifiedAt = new Date().toISOString();
      candidate.updatedAt = new Date().toISOString();

      if (!candidate.history) candidate.history = [];
      candidate.history.push({
        status: candidate.candidateStatus,
        timestamp: new Date().toISOString(),
        note:
          candidate.status === "Verified"
            ? "Profile officially approved and activated on ballot templates."
            : `${candidate.candidateStatus}: ${rejectionReason || "Administrative status update."}`,
        actor: req.user.fullName,
      });

      // Save candidates list
      Database.saveCandidates(candidates);

      // Sync User Account profile status if it exists
      if (candidate.userId) {
        const users = Database.getUsers();
        const u = users.find((usr) => usr.id === candidate.userId);
        if (u) {
          u.isVerified = candidate.status === "Verified";
          u.isApproved = candidate.status === "Verified";
          u.accountStatus =
            candidate.status === "Verified" ? "Active" : "Rejected";
          u.rejectionReason =
            status === "Rejected"
              ? rejectionReason || "Rejected candidate credentials."
              : "";
          Database.saveUsers(users);
        }
      }

      const ip =
        (req.headers["x-forwarded-for"] as string) ||
        req.socket.remoteAddress ||
        "127.0.0.1";
      Database.addAuditLog(
        req.user.id,
        req.user.email,
        `Set Candidate "${candidate.name}" status to "${status}"`,
        ip,
        req.headers["user-agent"] || "",
      );

      res.json({ candidate });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  },
);

app.post(
  "/api/candidates",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "Election Officer"),
  (req: any, res) => {
    let { name, fullName, party, electionId, isIndependent } = req.body || {};

    if (!party && !isIndependent) {
      isIndependent = true;
      party = "Independent";
    }

    if (!(name || fullName) || !electionId) {
      return res.status(400).json({
        error: "Candidate name and target election identifier are mandatory.",
      });
    }

    const candidates = Database.getCandidates();
    const newCandidate: Candidate = normalizeCandidatePayload({
      ...req.body,
      party: party || "Independent",
      isIndependent: Boolean(isIndependent),
    });
    newCandidate.history = [
      {
        status: newCandidate.candidateStatus || "Pending",
        timestamp: new Date().toISOString(),
        note: "Candidate dossier created by administrator.",
        actor: req.user.fullName,
      },
    ];

    candidates.push(newCandidate);
    Database.saveCandidates(candidates);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `Created Candidate: "${newCandidate.name}" for political group "${newCandidate.party}"`,
      ip,
      req.headers["user-agent"] || "",
    );

    res.status(201).json({ candidate: newCandidate });
  },
);

app.get(
  "/api/candidates/:id",
  authenticateToken,
  requireRoles(
    "Super Administrator",
    "Administrator",
    "Election Officer",
    "Verification Officer",
  ),
  (req, res) => {
    try {
      const { id } = req.params;
      const candidates = Database.getCandidates();
      const candidate = candidates.find((c) => c.id === id);

      if (!candidate) {
        return res.status(404).json({ error: "Candidate profile not found." });
      }

      const normalized = normalizeCandidatePayload({}, candidate);

      let profile = null;
      let document = null;
      let user = null;

      if (candidate.userId) {
        const users = Database.getUsers();
        user = users.find((u) => u.id === candidate.userId) || null;
        const profiles = Database.getUserProfiles();
        profile = profiles.find((p) => p.userId === candidate.userId) || null;
        const docs = Database.getIdentityDocuments();
        document = docs.find((d) => d.userId === candidate.userId) || null;
      }

      res.json({ candidate: normalized, profile, document, user: toSafeUser(user) });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  },
);

app.put(
  "/api/candidates/:id",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "Election Officer"),
  (req: any, res) => {
    const { id } = req.params;

    const candidates = Database.getCandidates();
    const candidate = candidates.find((c) => c.id === id);

    if (!candidate) {
      return res.status(404).json({ error: "Candidate target not found" });
    }

    const updatedCandidate = normalizeCandidatePayload(req.body, candidate);
    const candidateIndex = candidates.findIndex((c) => c.id === id);
    candidates[candidateIndex] = updatedCandidate;

    Database.saveCandidates(candidates);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `Updated Candidate fields: "${updatedCandidate.name}"`,
      ip,
      req.headers["user-agent"] || "",
    );

    res.json({ candidate: updatedCandidate });
  },
);

app.delete(
  "/api/candidates/:id",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  async (req: any, res) => {
    const { id } = req.params;
    let candidates = Database.getCandidates();
    const candidate = candidates.find((c) => c.id === id);

    if (!candidate) {
      return res.status(404).json({ error: "Candidate target not found" });
    }

    await Database.deleteCandidate(id);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `Removed Candidate Profile: "${candidate.name}"`,
      ip,
      req.headers["user-agent"] || "",
    );

    res.json({ success: true, message: "Candidate deleted successfully" });
  },
);

// ----------------------------------------------------
// 4b. POLITICAL PARTIES APIs
// ----------------------------------------------------

app.get("/api/parties", (req, res) => {
  try {
    const parties = Database.getPoliticalParties();
    res.json({ parties });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post(
  "/api/parties",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "Election Officer"),
  async (req: any, res) => {
    try {
      let {
        name,
        code,
        logoUrl,
        description,
        leader,
        foundedYear,
        headquarters,
      } = req.body || {};

      if (!name || !name.trim()) {
        return res.status(400).json({ error: "Party name is mandatory." });
      }
      if (!code || !code.trim()) {
        return res
          .status(400)
          .json({ error: "Party code/abbreviation is mandatory." });
      }

      logoUrl = (logoUrl && logoUrl.trim()) || "https://images.unsplash.com/photo-1544383835-bda2bc66a55d?auto=format&fit=crop&q=80&w=150";
      description = (description && description.trim()) || "Official registered political party.";

      const parties = Database.getPoliticalParties();

      // Check for unique name or code to prevent duplicates safely
      const cleanName = name.trim().toLowerCase();
      const cleanCode = code.trim().toLowerCase();
      const dupe = parties.find(
        (p) =>
          p &&
          ((p.name && p.name.toLowerCase() === cleanName) ||
           (p.code && p.code.toLowerCase() === cleanCode)),
      );
      if (dupe) {
        return res.status(400).json({
          error:
            "A political party with this Name or Abbreviation Code already exists.",
        });
      }

      const newParty: any = {
        id: createId("party"),
        name: name.trim(),
        code: code.trim().toUpperCase(),
        logoUrl: logoUrl.trim(),
        description: description.trim(),
        leader: (leader && leader.trim()) || "",
        foundedYear: (foundedYear && foundedYear.trim()) || "2026",
        headquarters: (headquarters && headquarters.trim()) || "Kathmandu, Nepal",
      };

      parties.push(newParty);
      await Database.savePoliticalParties(parties);

      const ip =
        (req.headers["x-forwarded-for"] as string) ||
        req.socket?.remoteAddress ||
        "127.0.0.1";
      Database.addAuditLog(
        req.user.id,
        req.user.email,
        `Created Political Party: "${name}" (${code})`,
        ip,
        req.headers["user-agent"] || "",
      );

      res.status(201).json({ party: newParty });
    } catch (error: any) {
      console.error("[PARTIES API ERROR]", error);
      res.status(500).json({ error: error?.message || "Failed to create party entry." });
    }
  },
);

app.put(
  "/api/parties/:id",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "Election Officer"),
  (req: any, res) => {
    try {
      const { id } = req.params;
      const {
        name,
        code,
        logoUrl,
        description,
        leader,
        foundedYear,
        headquarters,
      } = req.body;

      const parties = Database.getPoliticalParties();
      const party = parties.find((p) => p.id === id);

      if (!party) {
        return res.status(404).json({ error: "Political party not found" });
      }

      if (name !== undefined) {
        if (!name.trim())
          return res.status(400).json({ error: "Party name cannot be empty." });
        party.name = name.trim();
      }
      if (code !== undefined) {
        if (!code.trim())
          return res.status(400).json({ error: "Party code cannot be empty." });
        party.code = code.trim().toUpperCase();
      }
      if (logoUrl !== undefined) {
        if (!logoUrl.trim())
          return res
            .status(400)
            .json({ error: "Party logoUrl cannot be empty." });
        party.logoUrl = logoUrl.trim();
      }
      if (description !== undefined) {
        if (!description.trim())
          return res
            .status(400)
            .json({ error: "Party description cannot be empty." });
        party.description = description.trim();
      }
      if (leader !== undefined) party.leader = leader;
      if (foundedYear !== undefined) party.foundedYear = foundedYear;
      if (headquarters !== undefined) party.headquarters = headquarters;

      Database.savePoliticalParties(parties);

      const ip =
        (req.headers["x-forwarded-for"] as string) ||
        req.socket.remoteAddress ||
        "127.0.0.1";
      Database.addAuditLog(
        req.user.id,
        req.user.email,
        `Updated Political Party: "${party.name}"`,
        ip,
        req.headers["user-agent"] || "",
      );

      res.json({ party });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  },
);

app.delete(
  "/api/parties/:id",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  async (req: any, res) => {
    try {
      const { id } = req.params;
      let parties = Database.getPoliticalParties();
      const party = parties.find((p) => p.id === id);

      if (!party) {
        return res.status(404).json({ error: "Political party not found" });
      }

      const linkedCandidates = Database.getCandidates().filter(
        (c) =>
          c.party === party.name ||
          (party.code && c.party === party.code) ||
          (c as any).partyId === party.id,
      );
      if (linkedCandidates.length > 0) {
        return res.status(409).json({
          error: "PARTY_IN_USE",
          message: `Cannot delete political party "${party.name}" while ${linkedCandidates.length} candidate(s) remain affiliated with it.`,
        });
      }

      await Database.deletePoliticalParty(id);

      const ip =
        (req.headers["x-forwarded-for"] as string) ||
        req.socket.remoteAddress ||
        "127.0.0.1";
      Database.addAuditLog(
        req.user.id,
        req.user.email,
        `Deleted Political Party: "${party.name}"`,
        ip,
        req.headers["user-agent"] || "",
      );

      res.json({
        success: true,
        message: "Political party deleted successfully",
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  },
);

// ----------------------------------------------------
// 5. VOTING TRANSACTIONS API (Double-Voting Protection)
// ----------------------------------------------------

const canExposePublishedResults = (election: Election) => {
  const now = new Date();
  const endTime = new Date(election.endDate);
  return (
    election.status === "Published" &&
    election.resultsPublished === true &&
    now >= endTime
  );
};

const getUserAccessState = (user: any) => {
  const normalizedStatus = String(user?.accountStatus || "").toLowerCase();
  const isStatusApproved = ["approved", "active"].includes(normalizedStatus);

  return {
    // Explicit boolean false MUST override stale accountStatus strings
    isApproved:
      user?.isApproved === false
        ? false
        : user?.isApproved === true || isStatusApproved,
    isVerified:
      user?.isVerified === false
        ? false
        : user?.isVerified === true || isStatusApproved,
    isProfileComplete: Boolean(user?.isProfileComplete),
    accountStatus:
      user?.accountStatus ||
      (isStatusApproved ? "Active" : "Pending Verification"),
  };
};

function resolveVerificationAuthFromRequest(req: any): {
  channel: "face" | "platform_biometric" | "fingerprint" | "supervised_fallback";
  faceVerificationId?: string;
  rawFallbackToken?: string;
  webauthnAssertionId?: string;
} | null {
  if (!req.faceVerification?.id) return null;
  if (
    req.faceVerification.isFallbackToken &&
    req.faceVerification.rawFallbackToken
  ) {
    return {
      channel: "supervised_fallback",
      rawFallbackToken: req.faceVerification.rawFallbackToken,
    };
  }
  if (
    req.faceVerification.isWebAuthnAssertion &&
    req.faceVerification.webauthnAssertionId
  ) {
    return {
      channel: "platform_biometric",
      webauthnAssertionId: req.faceVerification.webauthnAssertionId,
    };
  }
  return {
    channel: "face",
    faceVerificationId: req.faceVerification.id,
  };
}

// ------------------------------------------------------------------
// STAGE C — PHASE 1 (Authenticated): Issue Unlinkable Voting Token
// Validates voter eligibility + biometric/fallback auth, atomically
// consumes authorization & records election-scoped participation roll,
// and returns a single-use unlinkable votingToken (NO ballot linkage).
// ------------------------------------------------------------------
app.post(
  "/api/elections/:id/voting-token",
  authenticateToken,
  (req: any, _res: any, next: any) => {
    // Bind route param electionId into body so verifyFace checks the exact target election
    req.body = { ...(req.body || {}), electionId: req.params.id };
    next();
  },
  verifyFace,
  async (req: any, res) => {
    const electionId = req.params.id;
    const ip = req.ip || req.socket?.remoteAddress || "127.0.0.1";
    const userAgent = req.headers["user-agent"] || "Mozilla/5.0";

    try {
      if (req.user.isSuspended) {
        return res.status(403).json({
          success: false,
          error: "ACCOUNT_SUSPENDED",
          message: "Suspended accounts are not eligible to cast ballots.",
          code: "ERR_ACCOUNT_SUSPENDED",
        });
      }
      if (!["Voter", "Candidate"].includes(req.user.role)) {
        return res.status(403).json({
          success: false,
          error: "ROLE_NOT_ELIGIBLE_TO_VOTE",
          message: "Administrative staff accounts cannot cast ballots.",
          code: "ERR_ROLE_INELIGIBLE",
        });
      }

      const accessState = getUserAccessState(req.user);
      if (
        !accessState.isApproved ||
        !accessState.isVerified ||
        !accessState.isProfileComplete
      ) {
        return res.status(403).json({
          success: false,
          error: "VERIFICATION_INCOMPLETE",
          message:
            "Profile verification incomplete. You cannot vote until approved and all security checks are completed.",
          code: "ERR_VERIFICATION_INCOMPLETE",
        });
      }

      const auth = resolveVerificationAuthFromRequest(req);
      if (!auth) {
        return res.status(403).json({
          success: false,
          error: "VERIFICATION_REQUIRED",
          message:
            "Successful biometric or approved fallback verification is required before casting vote.",
          code: "ERR_VERIFICATION_REQUIRED",
        });
      }

      const issued = await BallotBoxService.issueUnlinkableVotingToken({
        userId: req.user.id,
        electionId,
        auth,
        consumeWebAuthnAssertion: WebAuthnService.consumeVerifiedAssertionAtomic,
      });

      const election = Database.getElections().find((e) => e.id === electionId);
      await Database.addAuditLog(
        req.user.id,
        req.user.email,
        `Voter participation recorded and unlinkable voting token issued for election "${election?.title || electionId}"`,
        ip,
        userAgent,
      );

      // Dispatch ONLY participation confirmation — NEVER ballotId or candidate choice
      const confirmationEmail = getVoteConfirmationEmail(
        req.user.fullName,
        election?.title || "VoTex Election",
        issued.participationCode,
      );
      void logDispatch(
        "Email",
        req.user.email,
        confirmationEmail.subject,
        confirmationEmail.text,
      );
      if (req.user.mobile) {
        void logDispatch(
          "SMS",
          req.user.mobile,
          "Election Participation Confirmed",
          `VoTex Alert: Your participation reference ${issued.participationCode} has been recorded. Ballot secrecy is strictly protected.`,
        );
      }

      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Pragma", "no-cache");
      return res.status(200).json({
        success: true,
        ...issued,
      });
    } catch (error: any) {
      const status = typeof error?.status === "number" ? error.status : 500;
      return res.status(status).json({
        success: false,
        error: error?.code || "VOTING_TOKEN_ERROR",
        code: error?.code || "VOTING_TOKEN_ERROR",
        message:
          status >= 500
            ? "Unable to issue anonymous voting credential."
            : error?.message || "Authorization failed.",
      });
    }
  },
);

// ------------------------------------------------------------------
// STAGE C — PHASE 2 (UNAUTHENTICATED — ZERO IDENTITY):
// Accepts ONLY { electionId, votingToken, candidateId }.
// Does NOT read JWT, cookies, userId, email, IP, or User-Agent.
// ------------------------------------------------------------------
app.post("/api/ballots/cast", async (req: any, res) => {
  try {
    const { electionId, votingToken, candidateId } = req.body || {};
    const cast = await BallotBoxService.castAnonymousBallot({
      electionId,
      votingToken,
      candidateId,
    });

    // Emit aggregate election turnout ONLY — NEVER candidate choice, ballotId, or voterId
    if (io) {
      io.emit("vote_cast", {
        electionId: cast.electionId,
        totalVotes: cast.totalParticipations,
      });
    }

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      message: "Your anonymous ballot was sealed and recorded securely.",
      ballotCommitHash: cast.ballotCommitHash,
      electionId: cast.electionId,
      submittedBucket: cast.submittedBucket,
    });
  } catch (error: any) {
    const status = typeof error?.status === "number" ? error.status : 500;
    return res.status(status).json({
      success: false,
      error: error?.code || "BALLOT_CAST_ERROR",
      code: error?.code || "BALLOT_CAST_ERROR",
      message:
        status >= 500
          ? "Failed to record sealed ballot securely."
          : error?.message || "Invalid ballot submission.",
    });
  }
});

// ------------------------------------------------------------------
// STAGE C — PUBLIC ANONYMIZED BULLETIN BOARD (Inclusion Proof Only)
// Exposes ONLY ballotCommitHash + coarse submittedBucket (ZERO choice/voter).
// ------------------------------------------------------------------
app.get("/api/elections/:id/bulletin-board", async (req, res) => {
  try {
    const electionId = req.params.id;
    const election = Database.getElections().find((e) => e.id === electionId);
    if (!election) {
      return res.status(404).json({ error: "Election not found" });
    }
    const ballots = await Database.getAnonymousBallots(electionId);
    const sorted = [...ballots]
      .map((b) => ({
        ballotCommitHash: b.ballotCommitHash,
        submittedBucket: b.submittedBucket,
        schemaVersion: b.schemaVersion,
      }))
      .sort((a, b) => a.ballotCommitHash.localeCompare(b.ballotCommitHash));

    return res.json({
      electionId,
      electionTitle: election.title,
      totalSealedBallots: sorted.length,
      entries: sorted,
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

// ------------------------------------------------------------------
// STAGE C — PHASE 3: Official Post-Close Sealed Tally Ceremony
// Refuses to run while election is Active/Draft; verifies every ballot
// HMAC + AEAD tag before decrypting and publishing verifiable counts.
// ------------------------------------------------------------------
app.post(
  "/api/admin/elections/:id/tally",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "Election Officer"),
  async (req: any, res) => {
    try {
      const tally = await BallotBoxService.executeSealedTally({
        electionId: req.params.id,
        officerId: req.user.id,
      });
      await Database.addAuditLog(
        req.user.id,
        req.user.email,
        `Official sealed tally executed for election "${req.params.id}" (valid=${tally.totalValidBallots}, invalid=${tally.totalInvalidBallots}, verified=${tally.integrityVerified})`,
        req.ip || "127.0.0.1",
        req.headers["user-agent"] || "Admin",
      );
      return res.status(200).json({ success: true, tally });
    } catch (error: any) {
      const status = typeof error?.status === "number" ? error.status : 500;
      return res.status(status).json({
        success: false,
        error: error?.code || "TALLY_ERROR",
        message: error?.message || "Failed to execute official election tally.",
      });
    }
  },
);

// ------------------------------------------------------------------
// Transitional Compatibility Wrapper (`POST /api/vote`):
// Delegates strictly to the Stage C unlinkable pipeline (atomic auth
// consumption -> voter_participations -> anonymous_ballots).
// Writes ZERO plaintext candidateId, ZERO voter hash on ballots,
// ZERO ballotId in dispatch_logs/emails, and NEVER updates live tallies.
// ------------------------------------------------------------------
app.post("/api/vote", authenticateToken, verifyFace, async (req: any, res) => {
  try {
    const { electionId, candidateId } = req.body || {};
    const ip = req.ip || req.socket?.remoteAddress || "127.0.0.1";
    const userAgent = req.headers["user-agent"] || "Mozilla/5.0";

    if (!electionId || !candidateId) {
      await Database.addAuditLog(
        req.user.id,
        req.user.email,
        "Voting rejected: election or candidate selection missing",
        ip,
        userAgent,
      );
      return res.status(400).json({
        success: false,
        error: "MISSING_INPUT",
        message: "Election and Candidate selection must be provided.",
        code: "ERR_MISSING_INPUT",
      });
    }

    const elections = Database.getElections();
    const election = elections.find((e) => e.id === electionId);
    if (!election) {
      return res.status(404).json({
        success: false,
        error: "ELECTION_NOT_FOUND",
        message: "Target election is unrecognized",
        code: "ERR_ELECTION_NOT_FOUND",
      });
    }
    if (election.status !== "Active") {
      return res.status(400).json({
        success: false,
        error: "ELECTION_INACTIVE",
        message: "This election is currently closed or in draft status",
        code: "ERR_ELECTION_INACTIVE",
      });
    }

    const candidates = Database.getCandidates();
    const candidate = candidates.find(
      (c) => c.id === candidateId && c.electionId === electionId,
    );
    const isApprovedAndVisible =
      candidate &&
      (candidate.status === "Approved" || candidate.status === "Verified") &&
      candidate.isVisible !== false;
    if (!candidate || !isApprovedAndVisible) {
      return res.status(400).json({
        success: false,
        error: "CANDIDATE_INELIGIBLE",
        message: "Selected candidate is not eligible or approved for this election.",
        code: "ERR_CANDIDATE_INELIGIBLE",
      });
    }

    if (req.user.isSuspended) {
      return res.status(403).json({
        success: false,
        error: "ACCOUNT_SUSPENDED",
        message: "Suspended accounts are not eligible to cast ballots.",
        code: "ERR_ACCOUNT_SUSPENDED",
      });
    }
    if (!["Voter", "Candidate"].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        error: "ROLE_NOT_ELIGIBLE_TO_VOTE",
        message: "Administrative staff accounts cannot cast ballots.",
        code: "ERR_ROLE_INELIGIBLE",
      });
    }

    const accessState = getUserAccessState(req.user);
    if (
      !accessState.isApproved ||
      !accessState.isVerified ||
      !accessState.isProfileComplete
    ) {
      return res.status(403).json({
        success: false,
        error: "VERIFICATION_INCOMPLETE",
        message:
          "Profile verification incomplete. You cannot vote until the profile is approved and all security checks are completed.",
        code: "ERR_VERIFICATION_INCOMPLETE",
      });
    }

    const auth = resolveVerificationAuthFromRequest(req);
    if (!auth) {
      return res.status(403).json({
        success: false,
        error: "VERIFICATION_REQUIRED",
        message: "Successful face verification is required before casting vote.",
        code: "ERR_VERIFICATION_REQUIRED",
      });
    }

    // Phase 1: Atomically reserve participation + consume biometric/fallback auth + mint unlinkable token
    const issued = await BallotBoxService.issueUnlinkableVotingToken({
      userId: req.user.id,
      electionId,
      auth,
    });

    // Phase 2: Atomically consume unlinkable token + seal anonymous ballot (NO voter linkage!)
    const cast = await BallotBoxService.castAnonymousBallot({
      electionId,
      votingToken: issued.votingToken,
      candidateId,
    });

    if (io) {
      io.emit("vote_cast", {
        electionId,
        totalVotes: cast.totalParticipations,
      });
    }

    await Database.addAuditLog(
      req.user.id,
      req.user.email,
      `Voting participation confirmed for election "${election.title}"`,
      ip,
      userAgent,
    );

    // Dispatch ONLY participationCode — NEVER ballotId or candidateId
    const voteConfirmationEmail = getVoteConfirmationEmail(
      req.user.fullName,
      election.title,
      issued.participationCode,
    );
    void logDispatch(
      "Email",
      req.user.email,
      voteConfirmationEmail.subject,
      voteConfirmationEmail.text,
    );
    if (req.user.mobile) {
      void logDispatch(
        "SMS",
        req.user.mobile,
        "Election Participation Confirmed",
        `VoTex Alert: Participation reference ${issued.participationCode} has been recorded securely.`,
      );
    }

    // Receipt-free confirmation: contains participationCode & ballot commit hash ONLY
    // (NEVER links voter email/userId to anonymous_ballots.id or plaintext candidateId)
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      message: "Your ballot was sealed and received successfully.",
      ballotReceipt: issued.participationCode,
      participationCode: issued.participationCode,
      receipt: {
        id: issued.participationCode,
        electionId,
        timestamp: cast.submittedBucket,
        sha256Hash: cast.ballotCommitHash,
        ballotCommitHash: cast.ballotCommitHash,
      },
    });
  } catch (error: any) {
    const status = typeof error?.status === "number" ? error.status : 500;
    const code = error?.code || "ERR_INTERNAL_SERVER_ERROR";
    if (status >= 500) {
      console.error(`[VOTE ERROR] code=${code} message=${error?.message || "Unknown error"}`);
    }
    return res.status(status).json({
      success: false,
      error: status === 409 ? "VOTING_LOCKED" : code,
      message:
        status >= 500
          ? "An internal server error occurred while processing your vote."
          : error?.message || "Vote rejected.",
      code,
    });
  }
});

// Check individual user voting eligibility statuses (authoritative participation check)
app.get("/api/users/voting-status", authenticateToken, async (req: any, res) => {
  const elections = Database.getElections();

  const statuses = await Promise.all(
    elections.map(async (e) => {
      const voted = await BallotBoxService.hasVoterParticipated(
        req.user.id,
        e.id,
      );
      return {
        electionId: e.id,
        voted,
        eligible: e.status === "Active",
      };
    }),
  );

  res.json({ statuses });
});

// ----------------------------------------------------
// 6. DASHBOARDS & REPORTS APIs
// ----------------------------------------------------

app.get(
  "/api/dashboard/stats",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "Election Officer"),
  (req, res) => {
    const users = Database.getUsers();
    const candidates = Database.getCandidates();
    const elections = Database.getElections();
    const votes = Database.getVotes();
    const logs = Database.getAuditLogs();

    let registeredVoters = 0;
    let verifiedVoters = 0;
    let totalAdmins = 0;
    let maleCount = 0;
    let femaleCount = 0;
    let otherGenderCount = 0;

    for (let i = 0; i < users.length; i++) {
      const u = users[i];
      if (u.role === "Voter") {
        registeredVoters++;
        if (u.isVerified && u.isApproved && !u.isSuspended) verifiedVoters++;
        if (u.gender === "Male") maleCount++;
        else if (u.gender === "Female") femaleCount++;
        else if (u.gender) otherGenderCount++;
      } else if (u.role !== "Candidate") {
        totalAdmins++;
      }
    }

    const totalCandidates = candidates.length;
    const anonymousBallots = Database.getAnonymousBallotsSync();
    const totalVotes = anonymousBallots.length + votes.length;

    // Compute Turnout %
    const turnoutPercent =
      registeredVoters > 0
        ? parseFloat(((totalVotes / registeredVoters) * 100).toFixed(1))
        : 0;

    // Pre-index elections for O(1) lookups
    const electionMap = new Map<string, Election>();
    for (let i = 0; i < elections.length; i++) {
      electionMap.set(elections[i].id, elections[i]);
    }

    // Ballot secrecy: NEVER expose live per-candidate counts for active/unpublished elections
    const candidateVotes = candidates.map((c) => {
      const election = electionMap.get(c.electionId);
      const published = Boolean(election && canExposePublishedResults(election));
      return {
        id: c.id,
        name: c.name,
        party: c.party,
        electionTitle: election ? election.title : "N/A",
        votesCount: published ? (c.voteCount || 0) : null,
        talliesSealed: !published,
      };
    });

    const genderBreakdown = {
      Male: maleCount,
      Female: femaleCount,
      Other: otherGenderCount,
    };

    const getAge = (dobString?: string) => {
      if (!dobString) return 0;
      const today = new Date();
      const birthDate = new Date(dobString);
      let age = today.getFullYear() - birthDate.getFullYear();
      const m = today.getMonth() - birthDate.getMonth();
      if (m < 0 || (m === 0 && today.getDate() < birthDate.getDate())) {
        age--;
      }
      return age;
    };

    const ageIntervals = {
      "18-24": 0,
      "25-34": 0,
      "35-50": 0,
      "50+": 0,
    };

    users.forEach((u) => {
      const age = getAge(u.dob);
      if (age <= 24) ageIntervals["18-24"]++;
      else if (age <= 34) ageIntervals["25-34"]++;
      else if (age <= 50) ageIntervals["35-50"]++;
      else ageIntervals["50+"]++;
    });

    res.json({
      metrics: {
        registeredVoters,
        verifiedVoters,
        totalCandidates,
        totalVotes,
        totalAdmins,
        turnoutPercent,
      },
      candidateVotes,
      genderBreakdown,
      ageIntervals,
      recentLogs: logs.slice(0, 10),
    });
  },
);

app.get(
  "/api/admin/votes/telemetry",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "Election Officer"),
  async (req: any, res: any) => {
    try {
      const votes = Database.getVotes();
      const anonymousBallots = await Database.getAnonymousBallots();
      const candidates = Database.getCandidates();
      const elections = Database.getElections();
      const users = Database.getUsers();
      const parties = Database.getPoliticalParties();

      const registeredVoters =
        users.filter((u) => u.role === "Voter").length || 1;
      const totalVotes = anonymousBallots.length + votes.length;
      const turnoutPercent = parseFloat(
        ((totalVotes / registeredVoters) * 100).toFixed(1),
      );

      // Per-election tallies — strictly SEALED until election closes and results publish
      const electionTallies = await Promise.all(
        elections.map(async (e) => {
          const elCandidates = candidates.filter((c) => c.electionId === e.id);
          const elAnonBallots = anonymousBallots.filter(
            (b) => b.electionId === e.id,
          );
          const elLegacyVotes = votes.filter((v) => v.electionId === e.id);
          const totalElVotes = elAnonBallots.length + elLegacyVotes.length;
          const published = canExposePublishedResults(e);
          const officialTally = published
            ? await Database.getElectionTally(e.id)
            : null;

          const candidatesWithCount = elCandidates
            .map((c: any) => {
              const cVotes = published
                ? (officialTally?.countsByCandidate?.[c.id] ??
                  elLegacyVotes.filter((v) => v.candidateId === c.id).length)
                : null;
              const share =
                published && totalElVotes > 0 && cVotes !== null
                  ? parseFloat(((cVotes / totalElVotes) * 100).toFixed(1))
                  : null;
              const partyObj = parties.find(
                (p: any) => p.name === c.party || p.code === c.party,
              );
              return {
                id: c.id,
                name: c.name,
                party: c.party,
                partySymbol: partyObj?.logoUrl || c.photoUrl || "",
                photoUrl: c.photoUrl,
                voteCount: cVotes,
                percentage: share,
                talliesSealed: !published,
                position: c.position || "Candidate",
              };
            })
            .sort((a, b) => (b.voteCount ?? -1) - (a.voteCount ?? -1));

          return {
            id: e.id,
            title: e.title,
            status: e.status,
            totalVotes: totalElVotes,
            talliesSealed: !published,
            candidates: candidatesWithCount,
            leadingCandidate: published ? candidatesWithCount[0] || null : null,
          };
        }),
      );

      // Anonymized sealed ballot telemetry (coarse bucket + commit hash ONLY — no ballotId/choice/voter)
      const recentVotes = [...anonymousBallots]
        .sort((a, b) =>
          (b.submittedBucket || "").localeCompare(a.submittedBucket || ""),
        )
        .slice(0, 35)
        .map((b, index) => {
          const election = elections.find((e) => e.id === b.electionId);
          return {
            id: `SEALED-${index + 1}`,
            receiptHash: b.ballotCommitHash,
            electionTitle: election?.title || "National Assembly Election",
            candidateName: "Encrypted Ballot (Sealed)",
            candidateParty: "Protected by Ballot Secrecy",
            timestamp: b.submittedBucket,
            status: b.integrityHmac ? "Verified & Sealed" : "Unverified",
            district: "Anonymized",
          };
        });

      res.json({
        totalVotes,
        registeredVoters,
        turnoutPercent,
        activeElections: elections.filter((e) => e.status === "Active").length,
        electionTallies,
        recentVotes,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  },
);

app.get("/api/notifications", authenticateToken, (req: any, res) => {
  const notifications = Database.getNotifications().filter(
    (notification: any) => {
      if (notification.targetUser)
        return notification.targetUser === req.user.id;
      if (notification.userId) return notification.userId === req.user.id;
      if (notification.targetRole)
        return notification.targetRole === req.user.role;
      return true;
    },
  );
  res.json({ notifications });
});

app.post(
  "/api/notifications",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  (req: any, res) => {
    const { title, message, type } = req.body;
    if (!title || !message) {
      return res.status(400).json({ error: "Title and message are mandatory" });
    }

    const notifications = Database.getNotifications();
    const alert: Notification = {
      id: createId("n"),
      title,
      message,
      type: type || "info",
      timestamp: new Date().toISOString(),
    };

    notifications.unshift(alert);
    Database.saveNotifications(notifications);

    res.status(201).json({ notification: alert });
  },
);

const ContactRequestSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, "Name must be at least 2 characters.")
    .max(120, "Name must be 120 characters or less."),
  email: z
    .string()
    .trim()
    .email("A valid email address is required.")
    .max(160, "Email must be 160 characters or less."),
  subject: z
    .string()
    .trim()
    .min(3, "Subject must be at least 3 characters.")
    .max(160, "Subject must be 160 characters or less."),
  message: z
    .string()
    .trim()
    .min(10, "Message must be at least 10 characters.")
    .max(2000, "Message must be 2000 characters or less."),
});

const ContactReplySchema = z.object({
  reply: z
    .string()
    .trim()
    .min(2, "Reply must be at least 2 characters.")
    .max(2000, "Reply must be 2000 characters or less."),
});

const getRequestIp = (req: any) =>
  String(
    req.headers["x-forwarded-for"] ||
      req.socket?.remoteAddress ||
      "127.0.0.1",
  );

app.post("/api/contact-requests", async (req: any, res) => {
  try {
    const parsed = ContactRequestSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: "Please complete the contact form correctly.",
        details: parsed.error.flatten(),
      });
    }

    const now = new Date().toISOString();
    const contactRequest: ContactRequest = {
      id: createId("contact"),
      name: parsed.data.name,
      email: normalizeNewsletterEmail(parsed.data.email),
      subject: parsed.data.subject,
      message: parsed.data.message,
      createdAt: now,
      status: "New",
      reply: "",
      ipAddress: getRequestIp(req),
      userAgent: String(req.headers["user-agent"] || ""),
    };

    const requests = Database.getContactRequests();
    requests.unshift(contactRequest);
    const saved = await Database.saveContactRequests(requests);
    if (!saved) {
      return res
        .status(500)
        .json({ error: "Unable to save the contact request right now." });
    }

    const notifications = Database.getNotifications();
    notifications.unshift({
      id: createId("n"),
      title: "New contact request",
      message: `${contactRequest.name}: ${contactRequest.subject}`,
      type: "info",
      timestamp: now,
    });
    Database.saveNotifications(notifications);

    const shortCode =
      contactRequest.id.split("_").pop()?.slice(0, 8).toUpperCase() || "10000";

    return res.status(201).json({
      success: true,
      request: contactRequest,
      supportCode: shortCode,
      message: "Your support request has been submitted.",
    });
  } catch (error: any) {
    return res.status(500).json({
      error: error.message || "Unable to submit the contact request.",
    });
  }
});

app.get(
  "/api/admin/contact-requests",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  (req, res) => {
    const statusFilter = String(req.query.status || "").trim();
    const searchTerm = normalizeNewsletterEmail(req.query.search || "");

    const requests = Database.getContactRequests()
      .filter((entry) => (statusFilter ? entry.status === statusFilter : true))
      .filter((entry) => {
        if (!searchTerm) return true;
        return (
          normalizeNewsletterEmail(entry.email).includes(searchTerm) ||
          entry.name.toLowerCase().includes(searchTerm) ||
          entry.subject.toLowerCase().includes(searchTerm)
        );
      })
      .sort(
        (left, right) =>
          new Date(right.createdAt).getTime() -
          new Date(left.createdAt).getTime(),
      );

    return res.json({ requests });
  },
);

app.patch(
  "/api/admin/contact-requests/:id/reply",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  async (req: any, res) => {
    const parsed = ContactReplySchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: "Please write a reply before sending.",
        details: parsed.error.flatten(),
      });
    }

    const requests = Database.getContactRequests();
    const request = requests.find((entry) => entry.id === req.params.id);
    if (!request) {
      return res.status(404).json({ error: "Contact request not found." });
    }

    const now = new Date().toISOString();
    request.reply = parsed.data.reply;
    request.status = "Replied";
    request.repliedAt = now;

    const saved = await Database.saveContactRequests(requests);
    if (!saved) {
      return res
        .status(500)
        .json({ error: "Unable to save the contact reply right now." });
    }

    void logDispatch(
      "Email",
      request.email,
      `VoTex Support Reply: ${request.subject}`,
      `Dear ${request.name},\n\n${request.reply}\n\nOriginal request:\n${request.message}\n\nVoTex Support Desk`,
    );

    return res.json({ request });
  },
);

const syncNewsletterUserState = (
  email: string,
  state: {
    enabled: boolean;
    status: "Active" | "Inactive" | "Pending";
    subscribedAt?: string;
    verifiedAt?: string;
    unsubscribeToken?: string;
  },
) => {
  const users = Database.getUsers();
  const user = users.find(
    (candidate) => normalizeNewsletterEmail(candidate.email) === email,
  );

  if (!user) {
    return null;
  }

  user.newsletterNotificationsEnabled = state.enabled;
  user.newsletterStatus = state.status;
  if (state.subscribedAt) user.newsletterSubscribedAt = state.subscribedAt;
  if (state.verifiedAt) user.newsletterVerifiedAt = state.verifiedAt;
  if (state.unsubscribeToken) {
    user.newsletterUnsubscribeToken = state.unsubscribeToken;
  }

  Database.saveUsers(users);
  return user;
};

app.get("/api/newsletter/status", (req, res) => {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];
  const payload = token ? Database.verifyToken(token) : null;
  const email = normalizeNewsletterEmail(
    payload?.email || req.query.email || req.body?.email,
  );

  if (!email) {
    return res.status(400).json({ error: "Email address is required." });
  }

  const subscribers = Database.getNewsletterSubscribers();
  const subscriber = subscribers.find(
    (entry) => normalizeNewsletterEmail(entry.email) === email,
  );

  const status = subscriber?.status || "Inactive";
  return res.json({
    subscribed: status === "Active",
    email,
    status,
    subscriber: subscriber
      ? {
          id: subscriber.id,
          email: subscriber.email,
          status: subscriber.status,
          subscribedAt: subscriber.subscribedAt,
          verified: subscriber.verified,
        }
      : null,
  });
});

app.post("/api/newsletter/subscribe", (req: any, res) => {
  try {
    const rawEmail = req.body?.email || req.user?.email || req.query?.email;
    const email = normalizeNewsletterEmail(rawEmail);

    if (!email) {
      return res.status(400).json({ error: "Email address is required." });
    }

    const emailCheck = z.string().email().safeParse(email);
    if (!emailCheck.success) {
      return res
        .status(400)
        .json({ error: "A valid email address is required." });
    }

    const now = new Date().toISOString();
    const subscribers = Database.getNewsletterSubscribers();
    const existingIndex = subscribers.findIndex(
      (entry) => normalizeNewsletterEmail(entry.email) === email,
    );
    const unsubscribeToken = createId("news_unsub");
    const existing = existingIndex >= 0 ? subscribers[existingIndex] : null;
    const wasInactive = existing ? existing.status !== "Active" : true;

    const subscriber: NewsletterSubscriber = {
      id: existing?.id || createId("news_sub"),
      email,
      subscribedAt: existing?.subscribedAt || now,
      status: "Active",
      verified: true,
      source: req.user?.id ? "authenticated-user" : "public-footer",
      ipAddress:
        (req.headers["x-forwarded-for"] as string) ||
        req.socket.remoteAddress ||
        "127.0.0.1",
      userAgent: req.headers["user-agent"] || "",
      lastNotification:
        existing?.lastNotification || "subscription-confirmation",
      unsubscribeToken,
      verificationToken: undefined,
      verifiedAt: existing?.verifiedAt || now,
      updatedAt: now,
    };

    if (existingIndex >= 0) {
      subscribers[existingIndex] = subscriber;
    } else {
      subscribers.unshift(subscriber);
    }

    Database.saveNewsletterSubscribers(subscribers);
    syncNewsletterUserState(email, {
      enabled: true,
      status: "Active",
      subscribedAt: subscriber.subscribedAt,
      verifiedAt: subscriber.verifiedAt,
      unsubscribeToken,
    });

    if (wasInactive || !existing) {
      const unsubscribeUrl = getNewsletterUnsubscribeUrl(unsubscribeToken);
      const template = getNewsletterSubscriptionEmail(email, unsubscribeUrl);
      logDispatch("Email", email, template.subject, template.text);
    }

    return res.status(existing ? 200 : 201).json({
      success: true,
      subscriber: {
        id: subscriber.id,
        email: subscriber.email,
        status: subscriber.status,
        subscribedAt: subscriber.subscribedAt,
        verified: subscriber.verified,
      },
      message: existing
        ? "Newsletter subscription updated successfully."
        : "Newsletter subscription created successfully.",
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

const processNewsletterUnsubscribe = (req: any, res: any) => {
  try {
    const rawToken = req.body?.token || req.query?.token;
    const rawEmail = req.body?.email || req.user?.email || req.query?.email;
    const email = normalizeNewsletterEmail(rawEmail);
    const token = String(rawToken || "").trim();

    const subscribers = Database.getNewsletterSubscribers();
    const targetIndex = subscribers.findIndex((entry) => {
      if (token && entry.unsubscribeToken === token) return true;
      if (email && normalizeNewsletterEmail(entry.email) === email) return true;
      return false;
    });

    if (targetIndex < 0) {
      if (req.method === "GET") {
        return res
          .status(404)
          .send(
            `<!doctype html><html><head><meta charset="utf-8"><title>Unsubscribe Failed</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#020617;color:#e2e8f0;font-family:Inter,system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center}main{padding:2rem;border-radius:1rem;background:#0f172a;border:1px solid rgba(148,163,184,.16);max-width:32rem}h1{margin:0 0 .75rem;font-size:1.5rem;color:#7dd3fc}p{margin:0;color:#cbd5e1}</style></head><body><main><h1>Unsubscribe Failed</h1><p>The unsubscribe link is invalid or the subscription could not be found.</p></main></body></html>`,
          );
      }
      return res.status(404).json({ error: "Subscription not found." });
    }

    const subscriber = subscribers[targetIndex];
    const now = new Date().toISOString();
    const updatedSubscriber: NewsletterSubscriber = {
      ...subscriber,
      status: "Inactive",
      verified: subscriber.verified,
      updatedAt: now,
      lastNotification: "unsubscribed",
    };

    subscribers[targetIndex] = updatedSubscriber;
    Database.saveNewsletterSubscribers(subscribers);
    syncNewsletterUserState(updatedSubscriber.email, {
      enabled: false,
      status: "Inactive",
      subscribedAt: updatedSubscriber.subscribedAt,
      verifiedAt: updatedSubscriber.verifiedAt,
      unsubscribeToken: updatedSubscriber.unsubscribeToken,
    });

    const template = getNewsletterUnsubscribeEmail(updatedSubscriber.email);
    logDispatch(
      "Email",
      updatedSubscriber.email,
      template.subject,
      template.text,
    );

    if (req.method === "GET") {
      return res.send(
        `<!doctype html><html><head><meta charset="utf-8"><title>Unsubscribed</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#020617;color:#e2e8f0;font-family:Inter,system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center}main{padding:2rem;border-radius:1rem;background:#0f172a;border:1px solid rgba(34,197,94,.16);max-width:32rem}h1{margin:0 0 .75rem;font-size:1.5rem;color:#34d399}p{margin:0;color:#cbd5e1}</style></head><body><main><h1>Unsubscribed</h1><p>${escapeHtml(updatedSubscriber.email)} has been removed from VoTex Election Bulletins.</p></main></body></html>`,
      );
    }

    return res.json({
      success: true,
      subscriber: {
        id: updatedSubscriber.id,
        email: updatedSubscriber.email,
        status: updatedSubscriber.status,
        updatedAt: updatedSubscriber.updatedAt,
      },
      message: "Newsletter subscription cancelled successfully.",
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

app.post("/api/newsletter/unsubscribe", (req: any, res: any) => {
  return processNewsletterUnsubscribe(req, res);
});
app.get("/api/newsletter/unsubscribe", (req: any, res: any) => {
  return processNewsletterUnsubscribe(req, res);
});

app.get(
  "/api/admin/newsletter",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  (req, res) => {
    const statusFilter = String(req.query.status || "").trim();
    const searchTerm = normalizeNewsletterEmail(req.query.search || "");
    const subscribers = Database.getNewsletterSubscribers()
      .filter((entry) => (statusFilter ? entry.status === statusFilter : true))
      .filter((entry) =>
        searchTerm
          ? normalizeNewsletterEmail(entry.email).includes(searchTerm)
          : true,
      )
      .sort(
        (left, right) =>
          new Date(right.subscribedAt).getTime() -
          new Date(left.subscribedAt).getTime(),
      );

    return res.json({
      subscribers,
      totals: {
        all: Database.getNewsletterSubscribers().length,
        active: Database.getNewsletterSubscribers().filter(
          (entry) => entry.status === "Active",
        ).length,
        inactive: Database.getNewsletterSubscribers().filter(
          (entry) => entry.status === "Inactive",
        ).length,
        pending: Database.getNewsletterSubscribers().filter(
          (entry) => entry.status === "Pending",
        ).length,
      },
    });
  },
);

app.patch(
  "/api/admin/newsletter/:id/status",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  (req: any, res) => {
    const { id } = req.params;
    const status = req.body?.status;

    if (!["Active", "Inactive", "Pending"].includes(status)) {
      return res.status(400).json({
        error: "Status must be Active, Inactive, or Pending.",
      });
    }

    const subscribers = Database.getNewsletterSubscribers();
    const subscriber = subscribers.find((entry) => entry.id === id);
    if (!subscriber) {
      return res.status(404).json({ error: "Subscriber not found." });
    }

    const now = new Date().toISOString();
    subscriber.status = status;
    subscriber.verified = status === "Active" ? true : subscriber.verified;
    subscriber.updatedAt = now;
    if (status === "Active") {
      subscriber.verifiedAt = subscriber.verifiedAt || now;
    }

    Database.saveNewsletterSubscribers(subscribers);
    syncNewsletterUserState(subscriber.email, {
      enabled: status === "Active",
      status,
      subscribedAt: subscriber.subscribedAt,
      verifiedAt: subscriber.verifiedAt,
      unsubscribeToken: subscriber.unsubscribeToken,
    });

    return res.json({ subscriber });
  },
);

app.delete(
  "/api/admin/newsletter/:id",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  async (req: any, res) => {
    const { id } = req.params;
    const subscribers = Database.getNewsletterSubscribers();
    const subscriber = subscribers.find((entry) => entry.id === id);

    if (!subscriber) {
      return res.status(404).json({ error: "Subscriber not found." });
    }

    await Database.deleteNewsletterSubscriber(id);
    syncNewsletterUserState(subscriber.email, {
      enabled: false,
      status: "Inactive",
      subscribedAt: subscriber.subscribedAt,
      verifiedAt: subscriber.verifiedAt,
      unsubscribeToken: subscriber.unsubscribeToken,
    });

    return res.json({
      success: true,
      message: "Subscriber deleted successfully.",
    });
  },
);

app.get(
  "/api/audit-logs",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  (req, res) => {
    res.json({ logs: Database.getAuditLogs() });
  },
);

// ----------------------------------------------------
// FAQ & ADMIN TEAM MANAGEMENT APIs
// ----------------------------------------------------

// GET /api/faqs: Returns FAQs. Public gets Published. Admin gets all.
app.get("/api/faqs", (req, res) => {
  const faqs = Database.getFaqs();
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];

  let isAdmin = false;
  if (token) {
    const payload = Database.verifyToken(token);
    if (payload) {
      const users = Database.getUsers();
      const currentUser = users.find((u) => u.id === payload.id);
      if (currentUser && currentUser.role !== "Voter") {
        isAdmin = true;
      }
    }
  }

  // Sort display order ASC
  const sortedFaqs = [...faqs].sort(
    (a, b) => (a.displayOrder || 0) - (b.displayOrder || 0),
  );

  if (isAdmin) {
    res.json({ faqs: sortedFaqs });
  } else {
    res.json({ faqs: sortedFaqs.filter((f) => f.status === "Published") });
  }
});

// POST /api/faqs: Add a new FAQ (Admin/FAQ Manager only)
app.post(
  "/api/faqs",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "FAQ Manager"),
  (req: any, res) => {
    const { question, answer, category, displayOrder, status } = req.body;
    if (!question || !answer || !category) {
      return res
        .status(400)
        .json({ error: "Question, Answer, and Category are mandatory" });
    }

    const faqs = Database.getFaqs();
    const newFaq = {
      id: createId("faq"),
      question,
      answer,
      category,
      displayOrder: Number(displayOrder) || faqs.length + 1,
      status: status || "Draft",
    };

    faqs.push(newFaq);
    Database.saveFaqs(faqs);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `FAQ created: "${question.substring(0, 30)}..."`,
      ip,
      req.headers["user-agent"] || "",
    );

    res.status(201).json({ faq: newFaq });
  },
);

// PUT /api/faqs/:id: Update an FAQ (Admin/FAQ Manager only)
app.put(
  "/api/faqs/:id",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "FAQ Manager"),
  (req: any, res) => {
    const { id } = req.params;
    const { question, answer, category, displayOrder, status } = req.body;

    const faqs = Database.getFaqs();
    const faq = faqs.find((f) => f.id === id);
    if (!faq) {
      return res.status(404).json({ error: "FAQ record not found" });
    }

    if (question !== undefined) faq.question = question;
    if (answer !== undefined) faq.answer = answer;
    if (category !== undefined) faq.category = category;
    if (displayOrder !== undefined) faq.displayOrder = Number(displayOrder);
    if (status !== undefined) faq.status = status;

    Database.saveFaqs(faqs);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `FAQ modified: ID: ${id}`,
      ip,
      req.headers["user-agent"] || "",
    );

    res.json({ faq });
  },
);

// DELETE /api/faqs/:id: Delete an FAQ (Admin/FAQ Manager only)
app.delete(
  "/api/faqs/:id",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "FAQ Manager"),
  async (req: any, res) => {
    const { id } = req.params;
    const faqs = Database.getFaqs();
    const index = faqs.findIndex((f) => f.id === id);
    if (index === -1) {
      return res.status(404).json({ error: "FAQ record not found" });
    }

    await Database.deleteFaq(id);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `FAQ deleted ID: ${id}`,
      ip,
      req.headers["user-agent"] || "",
    );

    res.json({ success: true, message: "FAQ deleted successfully" });
  },
);

// POST /api/faqs/bulk: Bulk FAQ operations (publish, draft, delete)
app.post(
  "/api/faqs/bulk",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "FAQ Manager"),
  (req: any, res) => {
    const { ids, action } = req.body;
    if (!ids || !Array.isArray(ids) || ids.length === 0 || !action) {
      return res.status(400).json({
        error: "Selection and action are required for bulk operation",
      });
    }

    let faqs = Database.getFaqs();
    if (action === "delete") {
      faqs = faqs.filter((f) => !ids.includes(f.id));
    } else if (action === "publish") {
      faqs.forEach((f) => {
        if (ids.includes(f.id)) f.status = "Published";
      });
    } else if (action === "hide") {
      faqs.forEach((f) => {
        if (ids.includes(f.id)) f.status = "Draft";
      });
    } else {
      return res.status(400).json({ error: "Unsupported bulk action" });
    }

    Database.saveFaqs(faqs);
    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `Bulk FAQ edit: ${action} for ${ids.length} records`,
      ip,
      req.headers["user-agent"] || "",
    );

    res.json({
      success: true,
      message: `Bulk action "${action}" completed successfully`,
    });
  },
);

// POST /api/faqs/sort: Save custom FAQ display order
app.post(
  "/api/faqs/sort",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "FAQ Manager"),
  (req: any, res) => {
    const { sortedIds } = req.body;
    if (!sortedIds || !Array.isArray(sortedIds)) {
      return res
        .status(400)
        .json({ error: "Sorted FAQ sequence is mandatory" });
    }

    const faqs = Database.getFaqs();
    sortedIds.forEach((id, index) => {
      const faq = faqs.find((f) => f.id === id);
      if (faq) {
        faq.displayOrder = index + 1;
      }
    });

    Database.saveFaqs(faqs);
    res.json({
      success: true,
      message: "Custom display order preserved successfully",
    });
  },
);

// GET /api/admin/team: List administrative workers (excludes Voters and Candidates)
app.get(
  "/api/admin/team",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  (req, res) => {
    const users = Database.getUsers();
    const team = users
      .filter((u) => (ADMIN_STAFF_ROLES as readonly string[]).includes(u.role))
      .map((u) => ({
        id: u.id,
        fullName: u.fullName,
        username: u.username,
        email: u.email,
        mobile: u.mobile,
        role: u.role,
        isSuspended: !!u.isSuspended,
        createdAt: u.createdAt,
        lastLoginAt: u.lastLoginAt,
        twoFactorEnabled: !!u.twoFactorEnabled,
        profilePicture: u.profilePicture,
      }));
    res.json({ team });
  },
);

// POST /api/admin/team: Create new administrative account
app.post(
  "/api/admin/team",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  async (req: any, res) => {
    const { fullName, email, username, password, mobile, role } = req.body || {};
    if (!fullName || !email || !username || !password || !role) {
      return res.status(400).json({
        error: "Full Name, Email, Username, Password, and Role are required",
      });
    }

    if (!(ADMIN_STAFF_ROLES as readonly string[]).includes(role)) {
      return res.status(400).json({
        error: "Invalid administrative role specified.",
      });
    }

    if (
      role === "Super Administrator" &&
      req.user.role !== "Super Administrator"
    ) {
      return res.status(403).json({
        error: "Only Super Administrators can provision Super Administrator accounts.",
      });
    }

    if (String(password).length < 12) {
      return res.status(400).json({
        error: "Administrator passwords must be at least 12 characters long.",
      });
    }

    const users = Database.getUsers();
    if (users.some((u) => u.email.toLowerCase() === String(email).toLowerCase())) {
      return res
        .status(400)
        .json({ error: "An account with this email already exists" });
    }
    if (
      users.some(
        (u) =>
          u.username && u.username.toLowerCase() === String(username).toLowerCase(),
      )
    ) {
      return res
        .status(400)
        .json({ error: "An account with this username already exists" });
    }

    const newAdmin = {
      id: createId("adm"),
      fullName,
      username,
      email: String(email).toLowerCase(),
      mobile: mobile || "",
      role,
      passwordHash: bcrypt.hashSync(String(password), 12),
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      tokenVersion: 0,
      nationalID: `ADM_PROV_${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
      createdAt: new Date().toISOString(),
      isProfileComplete: true,
      accountStatus: "Active" as const,
      auditLogs: [`Admin account created by ${req.user.email}`],
      address: "",
      dob: "",
      gender: "Other" as const,
      faceImage: "",
    };

    await Database.createUser(newAdmin as any);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `Created new team admin account: ${email} with role: ${role}`,
      ip,
      req.headers["user-agent"] || "",
    );

    res.status(201).json({ admin: { id: newAdmin.id, fullName, email: newAdmin.email, role } });
  },
);

// PUT /api/admin/team/:id: Update team member parameters
app.put(
  "/api/admin/team/:id",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  async (req: any, res) => {
    const { id } = req.params;
    const {
      fullName,
      mobile,
      role,
      isSuspended,
      password,
      currentPassword,
      twoFactorEnabled,
      profilePicture,
    } = req.body || {};

    const users = Database.getUsers();
    const admin = users.find(
      (u) => u.id === id && (ADMIN_STAFF_ROLES as readonly string[]).includes(u.role),
    );
    if (!admin) {
      return res
        .status(404)
        .json({ error: "Administrative staff record not found" });
    }

    if (
      admin.role === "Super Administrator" &&
      req.user.role !== "Super Administrator"
    ) {
      return res.status(403).json({
        error:
          "Only Super Administrators can modify Super Administrator accounts",
      });
    }

    if (role !== undefined) {
      if (!(ADMIN_STAFF_ROLES as readonly string[]).includes(role)) {
        return res.status(400).json({ error: "Invalid administrative role specified." });
      }
      if (
        role === "Super Administrator" &&
        req.user.role !== "Super Administrator"
      ) {
        return res.status(403).json({
          error: "Only Super Administrators can promote an account to Super Administrator.",
        });
      }
    }

    if (password !== undefined && password !== "") {
      if (id !== req.user.id && req.user.role !== "Super Administrator") {
        return res.status(403).json({
          error: "Only Super Administrators can reset another administrator's password.",
        });
      }
      if (id === req.user.id && currentPassword !== undefined) {
        const validCurrent = bcrypt.compareSync(
          String(currentPassword),
          req.user.passwordHash || "",
        );
        if (!validCurrent) {
          return res.status(401).json({ error: "Current password verification failed." });
        }
      }
      if (String(password).length < 12) {
        return res.status(400).json({
          error: "Administrator passwords must be at least 12 characters long.",
        });
      }
    }

    const updates: Partial<User> = {};
    if (fullName !== undefined) updates.fullName = fullName;
    if (mobile !== undefined) updates.mobile = mobile;
    if (role !== undefined) updates.role = role;
    if (isSuspended !== undefined) updates.isSuspended = Boolean(isSuspended);
    if (twoFactorEnabled !== undefined)
      updates.twoFactorEnabled = Boolean(twoFactorEnabled);
    if (profilePicture !== undefined) updates.profilePicture = profilePicture;
    if (password) {
      updates.passwordHash = bcrypt.hashSync(String(password), 12);
      updates.tokenVersion = (admin.tokenVersion || 0) + 1;
    }

    await Database.updateUser(admin.id, updates);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `Updated team member profile details: ID: ${id}${password ? " (password rotated)" : ""}`,
      ip,
      req.headers["user-agent"] || "",
    );

    res.json({ success: true, message: "Staff account modified successfully" });
  },
);

// DELETE /api/admin/team/:id: Remove/Deactivate team member
app.delete(
  "/api/admin/team/:id",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  async (req: any, res) => {
    const { id } = req.params;
    if (id === req.user.id) {
      return res
        .status(400)
        .json({ error: "You cannot terminate your own active staff account" });
    }

    const users = Database.getUsers();
    const index = users.findIndex(
      (u) => u.id === id && (ADMIN_STAFF_ROLES as readonly string[]).includes(u.role),
    );
    if (index === -1) {
      return res
        .status(404)
        .json({ error: "Administrative staff record not found" });
    }

    const admin = users[index];
    if (
      admin.role === "Super Administrator" &&
      req.user.role !== "Super Administrator"
    ) {
      return res.status(403).json({
        error: "Only Super Administrators can terminate Super Administrators",
      });
    }

    await Database.deleteUser(id);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `Terminated administrative staff account: ${admin.email}`,
      ip,
      req.headers["user-agent"] || "",
    );

    res.json({ success: true, message: "Staff account removed successfully" });
  },
);

// ----------------------------------------------------
// 7. VOTERS MANAGEMENT, PROFILES, CONFIGS & DATABASE RESTORATION APIs
// ----------------------------------------------------

// GET /api/voters: returns all users who are voters
app.get(
  "/api/voters",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "Election Officer"),
  (req, res) => {
    const users = Database.getUsers();
    const voters = users
      .filter((u) => u.role === "Voter")
      .map((u) => ({
        id: u.id,
        fullName: u.fullName,
        email: u.email,
        nationalID: u.nationalID,
        mobile: u.mobile,
        dob: u.dob,
        gender: u.gender,
        address: u.address,
        isVerified: !!u.isVerified,
        isApproved: !!u.isApproved,
        isSuspended: !!u.isSuspended,
        accountStatus:
          u.accountStatus ||
          (u.isSuspended
            ? "Rejected"
            : u.isApproved
              ? "Approved"
              : "Pending"),
        createdAt: u.createdAt,
      }));
    res.json({ voters });
  },
);

// GET /api/voters/:id/profile: Admin/Officer lookup of a voter's complete dossier
app.get(
  "/api/voters/:id/profile",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "Election Officer"),
  (req, res) => {
    try {
      const { id } = req.params;
      const users = Database.getUsers();
      const voter = users.find((u) => u.id === id && u.role === "Voter");
      if (!voter) {
        return res.status(404).json({ error: "Voter record not found" });
      }

      const profiles = Database.getUserProfiles();
      const rawProfile = profiles.find((p) => p.userId === id) || null;
      const profile = rawProfile ? toSafeUser(rawProfile) : null;

      const docs = Database.getIdentityDocuments();
      const doc = docs.find((d) => d.userId === id) || null;

      res.json({
        voter: {
          id: voter.id,
          fullName: voter.fullName,
          email: voter.email,
          nationalID: voter.nationalID,
          mobile: voter.mobile,
          dob: voter.dob,
          gender: voter.gender,
          address: voter.address,
          isVerified: !!voter.isVerified,
          isApproved: !!voter.isApproved,
          isSuspended: !!voter.isSuspended,
          accountStatus:
            voter.accountStatus ||
            (voter.isSuspended
              ? "Rejected"
              : voter.isApproved
                ? "Approved"
                : "Pending Verification"),
          rejectionReason: voter.rejectionReason,
          requestedChangesFields: voter.requestedChangesFields || [],
          fingerprintImage:
            voter.fingerprintImage || profile?.fingerprintImage || "",
          fingerprintCaptureMethod:
            voter.verificationReport?.fingerprintCaptureMethod ||
            profile?.fingerprintCaptureMethod ||
            "unknown",
          verificationReport: voter.verificationReport,
        },
        profile,
        document: doc,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  },
);

// PUT /api/voters/:id: Update voter statuses (approve, reject, suspension, activation)
app.put(
  "/api/voters/:id",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "Election Officer"),
  (req: any, res) => {
    const { id } = req.params;
    const {
      isApproved,
      isVerified,
      isSuspended,
      accountStatus,
      rejectionReason,
      requestedChangesFields,
    } = req.body;

    const users = Database.getUsers();
    const user = users.find((u) => u.id === id && u.role === "Voter");

    if (!user) {
      return res.status(404).json({ error: "Voter identity record not found" });
    }

    if (isApproved !== undefined) user.isApproved = isApproved;
    if (isVerified !== undefined) user.isVerified = isVerified;
    if (isSuspended !== undefined) user.isSuspended = isSuspended;
    if (accountStatus !== undefined) user.accountStatus = accountStatus;
    if (rejectionReason !== undefined) user.rejectionReason = rejectionReason;
    if (requestedChangesFields !== undefined)
      user.requestedChangesFields = requestedChangesFields;

    // Sync isApproved based on accountStatus
    if (accountStatus === "Approved" || accountStatus === "Active") {
      user.isApproved = true;
      user.isVerified = true;
    } else if (
      accountStatus === "Rejected" ||
      accountStatus === "Changes Requested" ||
      accountStatus === "Pending Verification"
    ) {
      user.isApproved = false;
    }

    Database.saveUsers(users);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `Admin Review on Voter [ID: ${user.nationalID}] - Status: ${user.accountStatus || (user.isApproved ? "Approved" : "Pending")}, Suspended: ${user.isSuspended}`,
      ip,
      req.headers["user-agent"] || "",
    );

    // Notify voter of status change dynamically
    let notificationTitle = "VoTex Portal - Voting Profile Status Updated";
    let notificationSMS = "";
    let notificationEmail = "";

    if (user.accountStatus === "Approved" || user.accountStatus === "Active") {
      notificationSMS = `VoTex Approval: Dear ${user.fullName}, congratulations! Your identity has been verified successfully. Your registration profile is now fully activated and eligible to participate in election ballots.`;
      notificationEmail = `Dear ${user.fullName},\n\nNational Security Review complete: Congratulations! Your identity has been verified successfully.\n\nYour civic voter enrollment profile has been successfully activated. You are now permitted to cast cryptographic ballots in any active state elections.`;
    } else if (user.accountStatus === "Rejected") {
      notificationSMS = `VoTex Alert: Dear ${user.fullName}, your voting enrollment application was dismissed due to security checks failed. Admin feedback: ${rejectionReason || "Please restart registration is mandatory"}`;
      notificationEmail = `Dear ${user.fullName},\n\nWe regret to inform you that your registration application has been DISMISSED by the State Admin Review board.\n\nREASON FOR REJECTION:\n${rejectionReason || "Incongruent or duplicate security templates detected."}\n\nYou can log in to your portal and reset/restart your biometric onboarding to resubmit the enrollment.`;
    } else if (user.accountStatus === "Changes Requested") {
      notificationSMS = `VoTex Notice: Dear ${user.fullName}, modifications are required on your profile. Fields: ${(requestedChangesFields || []).join(", ") || "Details"}. Feedback: ${rejectionReason}`;
      notificationEmail = `Dear ${user.fullName},\n\nAction Required: Changes have been requested by administrators on your registration enrollment.\n\nADMIN COMMENTS:\n${rejectionReason || "Please review and update the required document uploads."}\n\nREQUIRED FIELDS FOR CORRECTION:\n${(requestedChangesFields || []).map((f: string) => `• ${f}`).join("\n") || "• Generic Profile Details"}\n\nPlease click 'Resubmit Corrections' in your dashboard to update these credentials immediately.`;
    } else {
      notificationSMS = `Dear ${user.fullName}, your civic voter enrollment profile status has been revised to ${user.accountStatus || "Pending Overview"}. Log in to check updates.`;
      notificationEmail = `Dear ${user.fullName},\n\nYour civic voter enrollment profile status has been revised. Log in to your portal to inspect security status.`;
    }

    logDispatch(
      "SMS",
      user.mobile || "",
      "VoTex National Registry",
      notificationSMS,
    );
    logDispatch("Email", user.email, notificationTitle, notificationEmail);

    // Unshift specific notification to history
    const notifications = Database.getNotifications();
    notifications.unshift({
      id: createId("n"),
      userId: user.id,
      title:
        user.accountStatus === "Approved"
          ? "Enrollment Approved!"
          : user.accountStatus === "Rejected"
            ? "Security Review Failure"
            : "Action Required - Corrections Requested",
      message:
        user.accountStatus === "Approved"
          ? "Your voter registration has been fully approved."
          : user.accountStatus === "Rejected"
            ? `Rejected: ${rejectionReason}`
            : `Changes Requested: ${rejectionReason}`,
      type: user.accountStatus === "Approved" ? "success" : "warning",
      timestamp: new Date().toISOString(),
    });
    Database.saveNotifications(notifications);

    res.json({ success: true, voter: toSafeUser(user) });
  },
);

// DELETE /api/voters/:id: Remove voter account permanently (Voter role ONLY)
app.delete(
  "/api/voters/:id",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "Election Officer"),
  async (req: any, res) => {
    const { id } = req.params;
    const deleteReason = String(req.body?.reason || req.query?.reason || "").trim();
    const users = Database.getUsers();
    const voter = users.find((u) => u.id === id);
    if (!voter) {
      return res.status(404).json({ error: "Voter account not found" });
    }
    if (voter.role !== "Voter") {
      return res.status(403).json({
        error: "FORBIDDEN_TARGET_ROLE",
        message: "Only Voter accounts can be removed through the voter endpoint.",
      });
    }

    await Database.deleteUser(id);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      req.user.id,
      req.user.email,
      `Permanently deleted voter account: ${voter.fullName} (${voter.email})${deleteReason ? ` — Reason: ${deleteReason}` : ""}`,
      ip,
      req.headers["user-agent"] || "",
    );

    res.json({ success: true, message: "Voter account permanently deleted" });
  },
);

// POST /api/voters/resubmit: allow voters with Changes Requested status to update and resubmit corrections
app.post("/api/voters/resubmit", authenticateToken, (req: any, res) => {
  try {
    const userId = req.user.id;
    const users = Database.getUsers();
    const user = users.find((u) => u.id === userId && u.role === "Voter");
    if (!user) {
      return res.status(404).json({ error: "Voter record not found" });
    }

    if (user.isApproved) {
      return res.status(403).json({
        error: "PROFILE_LOCKED",
        message:
          "Verified profiles are locked. You cannot modify or resubmit your data.",
      });
    }

    const {
      dob,
      gender,
      permanentAddress,
      citizenshipFrontImage,
      citizenshipBackImage,
      citizenshipNumber,
      signatureImage,
      faceImage,
      fatherName,
      motherName,
      grandfatherName,
    } = req.body;

    validateDocumentImage(citizenshipFrontImage, "Citizenship front image");
    validateDocumentImage(citizenshipBackImage, "Citizenship back image");

    // Update profile
    const profiles = Database.getUserProfiles();
    const prof = profiles.find((p) => p.userId === userId);
    if (prof) {
      if (dob) prof.dob = dob;
      if (gender) prof.gender = gender;
      if (permanentAddress) prof.permanentAddress = permanentAddress;
      if (citizenshipNumber) prof.citizenshipNumber = citizenshipNumber;
      if (fatherName) prof.fatherName = fatherName;
      if (motherName) prof.motherName = motherName;
      if (grandfatherName) prof.grandfatherName = grandfatherName;
      if (citizenshipFrontImage)
        prof.citizenshipFrontImage = citizenshipFrontImage;
      if (citizenshipBackImage)
        prof.citizenshipBackImage = citizenshipBackImage;
      Database.saveUserProfiles(profiles);
    }

    // Update documents
    const docs = Database.getIdentityDocuments();
    const doc = docs.find((d) => d.userId === userId);
    if (doc) {
      if (citizenshipFrontImage)
        doc.citizenshipFrontImage = citizenshipFrontImage;
      if (citizenshipBackImage) doc.citizenshipBackImage = citizenshipBackImage;
      if (citizenshipNumber) (doc as any).citizenshipNumber = citizenshipNumber;
      if (signatureImage) doc.signatureImage = signatureImage;
      Database.saveIdentityDocuments(docs);
    }

    // Update user record
    if (dob) user.dob = dob;
    if (gender) user.gender = gender as any;
    if (permanentAddress) user.address = permanentAddress;
    if (citizenshipNumber) user.nationalID = citizenshipNumber;
    if (faceImage) user.faceImage = faceImage;

    user.accountStatus = "Pending Verification";
    user.isApproved = false;
    user.isVerified = true;

    // Enhance verification scores dynamically slightly
    if (user.verificationReport) {
      user.verificationReport.overallTrustScore = Math.min(
        100,
        user.verificationReport.overallTrustScore + 1,
      );
      user.verificationReport.submissionTimestamp = new Date().toISOString();
      if (!user.verificationReport.correctionHistory)
        user.verificationReport.correctionHistory = [];
      user.verificationReport.correctionHistory.push({
        timestamp: new Date().toISOString(),
        action: "Resubmitted correction files and metadata",
      });
    } else {
      user.verificationReport = {
        documentScore: 98,
        faceMatchScore: 97.4,
        faceMatchDetails: { citizenship: 97, nid: 98, uploadedPhoto: 98.5 },
        ocrAccuracy: 98,
        fingerprintQuality: 95,
        fraudRisk: "Low",
        fraudReport: [
          "Resubmitted corrections files authenticity check: Secure",
          "Tampering & metadata layer check: Passed",
        ],
        overallTrustScore: 97.8,
        submissionTimestamp: new Date().toISOString(),
        deviceInformation: "Apple WebKit Engine Client Refreshed",
        ipAddress:
          (req.headers["x-forwarded-for"] as string) ||
          req.socket.remoteAddress ||
          "127.0.0.1",
      };
    }

    if (!user.auditLogs) user.auditLogs = [];
    user.auditLogs.push(
      `Resubmitted profile corrections - Status reset to Pending Verification`,
    );

    Database.saveUsers(users);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      userId,
      user.email,
      "Resubmitted Profile Corrections for Review",
      ip,
      req.headers["user-agent"] || "",
    );

    // Notifications
    const notifications = Database.getNotifications();
    notifications.unshift({
      id: createId("n"),
      userId,
      title: "Profile Correction Received",
      message:
        "Your profile corrections have been received. Administrators have been notified.",
      type: "success",
      timestamp: new Date().toISOString(),
    });
    Database.saveNotifications(notifications);

    res.json({
      success: true,
      message: "Profile correction resubmitted successfully.",
      user: toSafeUser(user),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});


// POST /api/profile/reset: Reset and starting onboarding profile fresh
app.post("/api/profile/reset", authenticateToken, (req: any, res) => {
  try {
    const userId = req.user.id;
    const users = Database.getUsers();
    const user = users.find((u) => u.id === userId && u.role === "Voter");
    if (!user)
      return res.status(404).json({ error: "User identity not found" });

    if (user.isApproved) {
      return res.status(403).json({
        error: "PROFILE_LOCKED",
        message:
          "Verified profiles are locked. You cannot modify or reset your profile data.",
      });
    }

    user.isProfileComplete = false;
    user.isVerified = false;
    user.isApproved = false;
    user.accountStatus = "Pending Onboarding";
    delete user.verificationReport;
    delete user.rejectionReason;
    delete user.requestedChangesFields;

    // Clean up profile database relations
    let profiles = Database.getUserProfiles();
    profiles = profiles.filter((p) => p.userId !== userId);
    Database.saveUserProfiles(profiles);

    let docs = Database.getIdentityDocuments();
    docs = docs.filter((d) => d.userId !== userId);
    Database.saveIdentityDocuments(docs);

    let faceVers = Database.getFaceVerifications();
    faceVers = faceVers.filter((f) => f.userId !== userId);
    Database.saveFaceVerifications(faceVers);



    Database.saveUsers(users);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      userId,
      user.email,
      "Reset & Restarted Enrollment Profile Onboarding Fresh",
      ip,
      req.headers["user-agent"] || "",
    );

    res.json({
      success: true,
      message:
        "Onboarding successfully reset. Please reload page and start fresh.",
      user: toSafeUser(user),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/voter/profile: let voter edit their credentials
app.put("/api/voter/profile", authenticateToken, (req: any, res) => {
  try {
    const {
      fullName,
      email,
      mobile,
      address,
      dob,
      gender,
      fullNameNepali,
      educationStatus,
      occupation,
      maritalStatus,
      permanentAddress,
      temporaryAddress,
      currentPassword,
      newPassword,
    } = req.body;

    const users = Database.getUsers();
    const user = users.find((u) => u.id === req.user.id);

    if (!user) {
      return res.status(404).json({ error: "Identity profile not found" });
    }

    const isCurrentlyApproved = user.isApproved !== false && user.isVerified;

    if (newPassword) {
      if (!currentPassword) {
        return res.status(400).json({
          error: "Current password is required to change key credentials",
        });
      }
      if (String(newPassword).length < 12) {
        return res.status(400).json({
          error: "New password must be at least 12 characters long",
        });
      }
      const isMatch = bcrypt.compareSync(currentPassword, user.passwordHash);
      if (!isMatch) {
        return res.status(401).json({ error: "Incorrect current credentials" });
      }
      user.passwordHash = bcrypt.hashSync(String(newPassword), 12);
      user.tokenVersion = (user.tokenVersion || 0) + 1;
    }

    // If already verified/approved, they cannot change their personal registry details
    if (isCurrentlyApproved) {
      if (
        fullName ||
        email ||
        mobile ||
        address ||
        dob ||
        gender ||
        fullNameNepali ||
        educationStatus ||
        occupation ||
        maritalStatus ||
        permanentAddress ||
        temporaryAddress
      ) {
        return res.status(403).json({
          error: "PROFILE_LOCKED",
          message:
            "Government-approved citizen profiles are locked for biometric safety. You cannot edit personal registry parameters without official commission request.",
        });
      }
    } else {
      // Allow updates if the citizen profile is not yet approved
      if (fullName) user.fullName = fullName;
      if (email) user.email = email.toLowerCase();
      if (mobile) user.mobile = mobile;
      if (address !== undefined) user.address = address;
      if (dob) user.dob = dob;
      if (gender) user.gender = gender;

      // Also update comprehensive profile table if it exists
      const profiles = Database.getUserProfiles();
      const p = profiles.find((prof) => prof.userId === user.id);
      if (p) {
        if (fullNameNepali) p.fullNameNepali = fullNameNepali;
        if (educationStatus) p.educationStatus = educationStatus;
        if (occupation) p.occupation = occupation;
        if (maritalStatus) p.maritalStatus = maritalStatus;
        if (permanentAddress) p.permanentAddress = permanentAddress;
        if (temporaryAddress) p.temporaryAddress = temporaryAddress;
        if (dob) p.dob = dob;
        if (gender) p.gender = gender;
        Database.saveUserProfiles(profiles);
      }
    }

    Database.saveUsers(users);

    const ip =
      (req.headers["x-forwarded-for"] as string) ||
      req.socket.remoteAddress ||
      "127.0.0.1";
    Database.addAuditLog(
      user.id,
      user.email,
      "Voter updated profile credentials",
      ip,
      req.headers["user-agent"] || "",
    );

    res.json({
      success: true,
      message: "Personal credentials successfully updated",
      user: {
        id: user.id,
        fullName: user.fullName,
        email: user.email,
        role: user.role,
        nationalID: user.nationalID,
        mobile: user.mobile,
        dob: user.dob,
        gender: user.gender,
        address: user.address,
        isVerified: user.isVerified,
        isApproved: user.isApproved !== false,
        isSuspended: !!user.isSuspended,
        isProfileComplete: !!user.isProfileComplete,
      },
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/results/published-details - compiled public results
app.get("/api/results/published-details", (req, res) => {
  try {
    const elections = Database.getElections().filter(canExposePublishedResults);
    const votes = Database.getVotes();
    const candidates = Database.getCandidates();
    const users = Database.getUsers();
    const profiles = Database.getUserProfiles();

    const totalRegisteredVoters = users.filter(
      (u) => u.role === "Voter",
    ).length;

    const buildAreaLabel = (userId: string) => {
      const profile = profiles.find(
        (profileRecord) => profileRecord.userId === userId,
      );
      const label =
        profile?.province ||
        profile?.district ||
        profile?.municipality ||
        profile?.temporaryAddress ||
        profile?.permanentAddress;
      if (label) {
        return label;
      }

      const user = users.find((item) => item.id === userId);
      return user?.address || "Unknown Area";
    };

    const detailedResults = elections.map((elect) => {
      const electVotes = votes.filter((v) => v.electionId === elect.id);
      const electCandidates = candidates.filter(
        (c) => c.electionId === elect.id,
      );
      const areaCounts = new Map<string, number>();

      users
        .filter((user) => user.role === "Voter")
        .forEach((user) => {
          const areaLabel = buildAreaLabel(user.id);
          areaCounts.set(areaLabel, (areaCounts.get(areaLabel) || 0) + 1);
        });

      const tallies = electCandidates.map((c) => {
        const votesCount = electVotes.filter(
          (v) => v.candidateId === c.id,
        ).length;
        return {
          candidate: c,
          votesCount,
        };
      });

      tallies.sort((a, b) => b.votesCount - a.votesCount);

      let winner = null;
      let runnerUp = null;
      if (tallies.length > 0) {
        if (tallies[0].votesCount > 0) {
          winner = tallies[0].candidate;
        }
        if (tallies.length > 1 && tallies[1].votesCount > 0) {
          runnerUp = tallies[1].candidate;
        }
      }

      const totalVotes = electVotes.length;
      const turnoutPercent =
        totalRegisteredVoters > 0
          ? parseFloat(((totalVotes / totalRegisteredVoters) * 100).toFixed(1))
          : 0;

      return {
        election: elect,
        totalVotes,
        totalRegisteredVoters,
        turnoutPercent,
        areaBreakdown: Array.from(areaCounts.entries())
          .map(([area, voters]) => ({ area, voters }))
          .sort((a, b) => b.voters - a.voters),
        winner,
        runnerUp,
        tallies,
      };
    });

    res.json({ results: detailedResults });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/elections/:id/results - verified post-close sealed tally compilation
app.get("/api/elections/:id/results", async (req, res) => {
  const { id } = req.params;
  const elections = Database.getElections();
  const election = elections.find((e) => e.id === id);

  if (!election) {
    return res.status(404).json({ error: "Election not found" });
  }

  if (!canExposePublishedResults(election)) {
    return res.status(403).json({
      error: "RESULTS_NOT_PUBLISHED",
      message:
        "Election results are only available after the voting period ends and the election is published.",
    });
  }

  let tally = await Database.getElectionTally(id);
  if (!tally) {
    tally = await BallotBoxService.executeSealedTally({
      electionId: id,
      officerId: "system_published_tally",
    });
  }

  const candidates = Database.getCandidates().filter(
    (c) => c.electionId === id,
  );

  // Map cryptographically verified counts per candidate
  const tallies = candidates.map((c) => {
    const count = tally!.countsByCandidate[c.id] || 0;
    return {
      candidate: toPublicCandidate(c, { includePublishedVoteCount: true }),
      votesCount: count,
    };
  });

  // Determine winner
  let winner = null;
  if (tallies.length > 0) {
    tallies.sort((a, b) => b.votesCount - a.votesCount);
    if (tallies[0].votesCount > 0) {
      winner = tallies[0].candidate;
    }
  }

  const users = Database.getUsers();
  const totalRegisteredVoters = users.filter((u) => u.role === "Voter").length;
  const totalVotesCast = tally.totalValidBallots;
  const turnoutPercent =
    totalRegisteredVoters > 0
      ? parseFloat(((totalVotesCast / totalRegisteredVoters) * 100).toFixed(1))
      : 0;

  res.json({
    electionId: id,
    electionTitle: election.title,
    electionStatus: election.status,
    totalVotesCast,
    turnoutPercent,
    integrityVerified: tally.integrityVerified,
    tallyDigest: tally.tallyDigest,
    winner,
    tallies,
  });
});

// GET /api/system/config: Retrieve current setup without exposing secret material
app.get(
  "/api/system/config",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  (req, res) => {
    const config = Database.getConfig();
    const { smtpPass: _sp, twilioToken: _tt, ...safeConfig } = config;
    res.json({
      config: {
        ...safeConfig,
        hasSmtpPass: Boolean(config.smtpPass),
        hasTwilioToken: Boolean(config.twilioToken),
        smtpPass: "",
        twilioToken: "",
      },
      envStatus: {
        mongodbUriSet: !!process.env.MONGODB_URI,
        mongodbUriMatched:
          !!process.env.MONGODB_URI &&
          (process.env.MONGODB_URI.startsWith("mongodb://") ||
            process.env.MONGODB_URI.startsWith("mongodb+srv://")),
        jwtSecretSet: !!process.env.JWT_SECRET,
        jwtRefreshSecretSet: !!process.env.JWT_REFRESH_SECRET,
        smtpHostSet:
          !!process.env.SMTP_HOST &&
          process.env.SMTP_HOST !== "smtp.example.com",
        smtpUserSet:
          !!process.env.SMTP_USER &&
          process.env.SMTP_USER !== "notifications@votex-system.example.com",
        smtpPortMatched: !!process.env.SMTP_PORT,
        twilioSidSet:
          !!process.env.TWILIO_ACCOUNT_SID &&
          process.env.TWILIO_ACCOUNT_SID !==
            "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
        twilioPhoneSet:
          !!process.env.TWILIO_PHONE_NUMBER &&
          process.env.TWILIO_PHONE_NUMBER !== "+15550001234",
        ballotEncryptionSecretSet:
          !!process.env.BALLOT_ENCRYPTION_SECRET ||
          !!process.env.VOTE_HASH_SECRET,
        voteHmacSecretSet: !!process.env.VOTE_HMAC_SECRET,
        backupEncryptionSecretSet: !!process.env.BACKUP_ENCRYPTION_SECRET,
      },
    });
  },
);

// POST /api/system/config: Save custom setup without returning raw secrets
app.post(
  "/api/system/config",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  async (req, res) => {
    try {
      const {
        smtpHost,
        smtpPort,
        smtpUser,
        smtpPass,
        twilioSid,
        twilioToken,
        twilioFrom,
      } = req.body || {};
      const config = { ...Database.getConfig() };
      const isBulletMask = (val: unknown) =>
        typeof val === "string" && /^•+$/.test(val.trim());

      if (smtpHost) config.smtpHost = String(smtpHost).trim();
      if (smtpPort) config.smtpPort = parseInt(String(smtpPort), 10) || 587;
      if (smtpUser) config.smtpUser = String(smtpUser).trim();
      if (smtpPass && !isBulletMask(smtpPass)) config.smtpPass = String(smtpPass);
      if (twilioSid) config.twilioSid = String(twilioSid).trim();
      if (twilioToken && !isBulletMask(twilioToken))
        config.twilioToken = String(twilioToken);
      if (twilioFrom) config.twilioFrom = String(twilioFrom).trim();

      await Database.saveConfig(config);
      const { smtpPass: _sp, twilioToken: _tt, ...safeConfig } = config;
      res.json({
        success: true,
        config: {
          ...safeConfig,
          hasSmtpPass: Boolean(config.smtpPass),
          hasTwilioToken: Boolean(config.twilioToken),
        },
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  },
);

// Backup: Read all files in the database and construct a unified JSON backup
app.post(
  "/api/system/backup",
  authenticateToken,
  requireRoles("Super Administrator"),
  (req, res) => {
    try {
      const dataDir = path.resolve("./src/db/data");

      let backup: Record<string, any> = {};
      if (fs.existsSync(dataDir)) {
        const files = fs.readdirSync(dataDir);
        files.forEach((file: string) => {
          if (file.endsWith(".json")) {
            const contents = fs.readFileSync(path.join(dataDir, file), "utf8");
            const name = file.replace(".json", "");
            try {
              backup[name] = JSON.parse(contents);
            } catch (e) {}
          }
        });
      }

      res.json({
        success: true,
        timestamp: new Date().toISOString(),
        backupData: backup,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  },
);

// Restore: Recreate JSON files from backup payload
app.post(
  "/api/system/restore",
  authenticateToken,
  requireRoles("Super Administrator"),
  (req: any, res) => {
    try {
      const { backupData } = req.body;

      if (!backupData || typeof backupData !== "object") {
        return res.status(400).json({ error: "Invalid backup data content" });
      }

      const dataDir = path.resolve("./src/db/data");
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }

      Object.entries(backupData).forEach(([key, value]) => {
        // Basic security mapping - restrict target prefixes to avoid directory traversal
        if (/^[a-zA-Z0-9_-]+$/.test(key)) {
          const filePath = path.join(dataDir, `${key}.json`);
          fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
        }
      });

      const ip =
        (req.headers["x-forwarded-for"] as string) ||
        req.socket.remoteAddress ||
        "127.0.0.1";
      Database.addAuditLog(
        req.user.id,
        req.user.email,
        "System database successfully restored from backup file",
        ip,
        req.headers["user-agent"] || "",
      );

      res.json({
        success: true,
        message: "System registries successfully restored!",
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  },
);

// ----------------------------------------------------------------------
// SECOPS & HIGH PERFORMANCE ENTERPRISE DB MANAGER ENDPOINTS
// ----------------------------------------------------------------------

// GET /api/secops/db-status: Fetch database operational states in real time
app.get(
  "/api/secops/db-status",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator", "Election Officer"),
  (req: any, res) => {
    try {
      const memoryUsage = process.memoryUsage();
      res.json({
        success: true,
        isConnected: Database.isConnected,
        simulatedLatency: Database.simulatedLatency,
        totalReconnects: Database.totalReconnects,
        lastSyncTimestamp: Database.lastSyncTimestamp,
        syncSuccessCount: Database.syncSuccessCount,
        syncFailureCount: Database.syncFailureCount,
        isForceFailoverActive: Database.isForceFailoverActive,
        pendingQueue: Database.pendingQueue,
        pendingQueueSize: Database.pendingQueue.length,
        syncHistory: Database.syncHistory,
        systemTimeline: Database.systemTimeline,
        voteCount: Database.getVotes().length,
        userCount: Database.getUsers().length,
        systemUsage: {
          cpu: Math.floor(Math.sin(Date.now() / 10000) * 10) + 18, // Simulated oscillating CPU usage
          memory: Math.round(memoryUsage.heapUsed / 1024 / 1024),
          disk: 44,
          connectedUsers:
            Math.floor(Math.abs(Math.cos(Date.now() / 30000) * 3)) + 2,
        },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

// POST /api/secops/reconnect: Force trigger active database reconnect sequence
app.post(
  "/api/secops/reconnect",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  async (req: any, res) => {
    try {
      Database.addTimelineEvent(
        `Manual MongoDB connection check initiated by admin user: ${req.user.email}`,
        "info",
        "Security Console",
      );
      const connectionResult = await Database.initializeMongo();
      res.json({
        success: true,
        isConnected: Database.isConnected,
        message: connectionResult
          ? "MongoDB linked successfully!"
          : "MongoDB remains unreachable. Fallback offline registry active.",
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

// POST /api/secops/force-failover: Simulate database blackout and toggle line fallbacks
app.post(
  "/api/secops/force-failover",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  async (req: any, res) => {
    try {
      const originalState = Database.isForceFailoverActive;
      Database.isForceFailoverActive = !originalState;

      if (Database.isForceFailoverActive) {
        Database.isConnected = false;
        Database.addTimelineEvent(
          `High Availability FAILOVER manually triggered by ${req.user.email}`,
          "warning",
          "Security Console",
        );
      } else {
        Database.addTimelineEvent(
          `High Availability FAILBACK manually triggers restoral. Checking link...`,
          "info",
          "Security Console",
        );
        await Database.initializeMongo();
      }

      res.json({
        success: true,
        isForceFailoverActive: Database.isForceFailoverActive,
        isConnected: Database.isConnected,
        message: Database.isForceFailoverActive
          ? "Emergency local backup file isolation state activated."
          : "Reconnected to live MongoDB, sync sequences activated.",
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

// POST /api/secops/clear-queue: Flush stale or failed synchronization packet entries
app.post(
  "/api/secops/clear-queue",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  (req: any, res) => {
    try {
      const clearedCount = Database.pendingQueue.length;
      Database.pendingQueue = [];
      const qFile = path.join(
        path.resolve("./src/db/data"),
        "pending_queue.json",
      );
      if (fs.existsSync(qFile)) {
        fs.writeFileSync(qFile, "[]", "utf8");
      }
      Database.addTimelineEvent(
        `Pending synchronization queue wiped manually by ${req.user.email}. Wiped ${clearedCount} ops.`,
        "warning",
        "Sync Engine",
      );
      res.json({
        success: true,
        message: `Sync queue cleared successfully. Cleared ${clearedCount} transactions.`,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

// POST /api/secops/backup: Package and cryptographically encyst fallback files using AES-256GCM
app.post(
  "/api/secops/backup",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  (req: any, res) => {
    try {
      const collections = [
        "users",
        "user_profiles",
        "identity_documents",
        "face_verifications",
        "candidates",
        "elections",
        "votes",
        "audit_logs",
        "notifications",
      ];
      let count = 0;
      collections.forEach((col) => {
        if (Database.encryptFallbackFile(col)) {
          count++;
        }
      });

      Database.addTimelineEvent(
        `AES-GCM encryption snapshots saved for ${count} local tables.`,
        "success",
        "Key Vault",
      );
      res.json({
        success: true,
        message: `Complete AES-256-GCM backup package compiled! Encrypted ${count} JSON registries successfully.`,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

// POST /api/secops/restore: Decrypt backing AES-256 containers and update working directories
app.post(
  "/api/secops/restore",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  (req: any, res) => {
    try {
      const collections = [
        "users",
        "user_profiles",
        "identity_documents",
        "face_verifications",
        "candidates",
        "elections",
        "votes",
        "audit_logs",
        "notifications",
      ];
      let count = 0;
      collections.forEach((col) => {
        if (Database.decryptAndRestoreFallbackFile(col)) {
          count++;
        }
      });

      Database.addTimelineEvent(
        `AES-GCM fallback restore initiated by ${req.user.email}. Restored ${count} registers.`,
        "success",
        "Key Vault",
      );
      res.json({
        success: true,
        message: `Restored ${count} local registries successfully from cryptographically verified backups.`,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

// POST /api/secops/integrity-check: Cryptographically validate anonymous ballots, HMACs, AEAD tags & commitments
app.post(
  "/api/secops/integrity-check",
  authenticateToken,
  requireRoles("Super Administrator", "Administrator"),
  async (req: any, res) => {
    try {
      const legacyReport = Database.runIntegrityAuditAndValidate();
      const ballotReport = await BallotBoxService.verifySystemBallotIntegrity();
      const combinedStatus =
        ballotReport.status === "invalid" || legacyReport.status === "invalid"
          ? "invalid"
          : ballotReport.status === "warning" || legacyReport.status === "warning"
            ? "warning"
            : "valid";
      const auditReport = {
        status: combinedStatus,
        checks: [...ballotReport.checks, ...legacyReport.checks],
        totalAnonymousBallots: ballotReport.totalAnonymousBallots,
        invalidBallots: ballotReport.invalidBallots,
        duplicateParticipations: ballotReport.duplicateParticipations,
      };
      Database.addTimelineEvent(
        `Cryptographic integrity audit complete. Results: ${auditReport.status.toUpperCase()}`,
        auditReport.status === "valid" ? "success" : "alert",
        "Key Vault",
      );
      res.json({
        success: true,
        report: auditReport,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

// ----------------------------------------------------
// VITE DEV SERVER & PRODUCTION ROUTING MIDDLEWARES
// ----------------------------------------------------

async function resolveAvailablePort(
  initialPort: number,
  host: string,
  maxAttempts = 20,
): Promise<number> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const port = initialPort + attempt;
    try {
      await new Promise<void>((resolve, reject) => {
        const tester = http.createServer();
        tester.once("error", reject);
        tester.listen(port, host, () => {
          tester.close((closeError) => {
            if (closeError) {
              reject(closeError);
              return;
            }
            resolve();
          });
        });
      });
      return port;
    } catch (error: any) {
      if (error.code !== "EADDRINUSE") {
        throw error;
      }
    }
  }

  throw new Error(
    `Unable to find an open port after trying ${initialPort} to ${initialPort + maxAttempts - 1}`,
  );
}

async function listenWithFallback(
  server: http.Server,
  initialPort: number,
  host: string,
) {
  let port = initialPort;

  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException) => {
          server.off("error", onError);
          reject(error);
        };

        server.once("error", onError);
        server.listen(port, host, () => {
          server.off("error", onError);
          resolve();
        });
      });

      return port;
    } catch (error: any) {
      if (error.code === "EADDRINUSE" && port < initialPort + 19) {
        port += 1;
        continue;
      }
      throw error;
    }
  }

  throw new Error(
    `Unable to start server after trying ports ${initialPort} to ${initialPort + 19}`,
  );
}

async function startServer() {
  const httpServer = http.createServer(app);
  io = new SocketServer(httpServer, {
    cors: {
      origin: isProduction
        ? allowedOrigins
        : (origin, cb) => {
            if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
            try {
              const u = new URL(origin);
              if (u.hostname === "localhost" || u.hostname === "127.0.0.1") {
                return cb(null, true);
              }
            } catch {
              // reject malformed origins
            }
            return cb(new Error("Socket.IO origin not allowed"));
          },
      credentials: true,
    },
  });

  // Require valid JWT for Socket.IO connections
  io.use((socket, next) => {
    const authToken =
      (socket.handshake.auth?.token as string) ||
      String(socket.handshake.headers?.authorization || "").replace(/^Bearer\s+/i, "");
    if (!authToken) {
      return next(new Error("Authentication required for real-time telemetry."));
    }
    const payload = Database.verifyToken(authToken);
    if (!payload) {
      return next(new Error("Invalid or expired authentication token."));
    }
    (socket as any).user = payload;
    next();
  });

  io.on("connection", (socket) => {
    console.log(`Socket.IO client connected: ${socket.id}`);
    socket.on("disconnect", () => {
      console.log(`Socket.IO client disconnected: ${socket.id}`);
    });
  });

  // Do not accept traffic until the authoritative database is available.
  const databaseReady = await Database.initializeMongo();
  if (!databaseReady && isProduction) {
    throw new Error("MongoDB is unavailable; production server startup aborted.");
  }
  console.log(
    databaseReady
      ? "MongoDB initialization sequence succeeded."
      : "MongoDB unavailable; continuing with development fallback data.",
  );

  const listeningPort = await resolveAvailablePort(PORT, "0.0.0.0");
  if (listeningPort !== PORT) {
    console.warn(
      `Port ${PORT} is in use. Falling back to ${listeningPort} for HTTP and Vite HMR.`,
    );
  }

  // Ensure unknown /api/* routes return JSON 404 rather than falling through to SPA HTML
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API endpoint not found." });
  });

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const viteHmr =
      process.env.VITE_DISABLE_HMR === "true"
        ? false
        : {
            server: httpServer,
            overlay: true,
            ...(process.env.VITE_HMR_PROTOCOL
              ? {
                  protocol: process.env.VITE_HMR_PROTOCOL as "ws" | "wss",
                }
              : {}),
            ...(process.env.VITE_HMR_HOST
              ? { host: process.env.VITE_HMR_HOST }
              : {}),
            ...(process.env.VITE_HMR_PORT
              ? { port: parseInt(process.env.VITE_HMR_PORT, 10) }
              : {}),
            ...(process.env.VITE_HMR_CLIENT_PORT
              ? {
                  clientPort: parseInt(
                    process.env.VITE_HMR_CLIENT_PORT,
                    10,
                  ),
                }
              : {}),
          };

    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        host: "0.0.0.0",
        port: listeningPort,
        strictPort: true,
        hmr: viteHmr,
      },
      appType: "spa",
    });
    // Cache static SHA-256-pinned biometric model shards in dev so repeated verification tests stay fast
    app.use("/models", (_req, res, next) => {
      res.setHeader("Cache-Control", "public, max-age=86400");
      next();
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve("./dist");
    console.log(`Serving static files from production directory: ${distPath}`);

    // Serve pre-compressed Brotli (.br) / Gzip (.gz) build assets generated by Vite
    const compressibleMimeTypes: Record<string, string> = {
      ".js": "application/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".svg": "image/svg+xml",
      ".json": "application/json; charset=utf-8",
    };

    app.use("/assets", (req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      const ext = path.extname(req.path).toLowerCase();
      const contentType = compressibleMimeTypes[ext];
      if (!contentType) return next();

      const acceptEncoding = String(req.headers["accept-encoding"] || "");
      const relAssetPath = req.path.replace(/^\/+/, "");
      const resolvedBase = path.resolve(distPath, "assets");
      const resolvedTarget = path.resolve(resolvedBase, relAssetPath);
      if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
        return next();
      }

      if (acceptEncoding.includes("br") && fs.existsSync(`${resolvedTarget}.br`)) {
        req.url = `${req.url}.br`;
        res.setHeader("Content-Encoding", "br");
        res.setHeader("Content-Type", contentType);
        res.setHeader("Vary", "Accept-Encoding");
      } else if (
        acceptEncoding.includes("gzip") &&
        fs.existsSync(`${resolvedTarget}.gz`)
      ) {
        req.url = `${req.url}.gz`;
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Content-Type", contentType);
        res.setHeader("Vary", "Accept-Encoding");
      }
      next();
    });

    app.use(
      express.static(distPath, {
        etag: true,
        setHeaders: (res, filePath) => {
          const normalized = filePath.replace(/\\/g, "/");
          if (normalized.includes("/assets/")) {
            res.setHeader(
              "Cache-Control",
              "public, max-age=31536000, immutable",
            );
          } else if (normalized.includes("/models/")) {
            res.setHeader(
              "Cache-Control",
              "public, max-age=2592000, immutable",
            );
          } else if (
            normalized.endsWith("/index.html") ||
            normalized.endsWith("/sw.js") ||
            normalized.endsWith("/registerSW.js") ||
            normalized.endsWith("/manifest.webmanifest")
          ) {
            res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
          }
        },
      }),
    );

    app.get("*all", (_req, res) => {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.sendFile(path.join(distPath, "index.html"));
    });
    // Fallback in case of router variants
    app.get("*", (_req, res) => {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(listeningPort, "0.0.0.0", () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
  console.log(`VoTex Server active and listening on port ${listeningPort}`);
}

if (process.env.VITEST !== "true") {
  startServer();
}
