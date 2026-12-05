/**
 * VoTex Dedicated External Fingerprint Scanner & Camera Feasibility Service (Stage F)
 *
 * Security & Honesty Rules:
 *  - Ordinary webcam / mobile cameras are NEVER accepted as fingerprint scanners
 *    (`CAMERA_CAPTURE_UNSUPPORTED`).
 *  - External USB/Bluetooth readers MUST be on an explicit, license-reviewed vendor/model
 *    allowlist, communicate over signed/attested channels, pass image quality AND an
 *    independent PAD check (quality score alone is NEVER proof of liveness!), and pass
 *    cross-session capture replay checks.
 *  - Because no physical certified fingerprint reader SDK is bundled in this repository,
 *    the production allowlist defaults to EMPTY (fail-closed: `EXTERNAL_READER_REQUIRED`),
 *    with strict contract validation ready for verified hardware integration.
 */

import crypto from "crypto";
import { z } from "zod";
import { Database } from "../src/db/dbService.js";
import type { PadDecision } from "./biometricProvider.service.js";

export interface AllowedScannerSpec {
  vendor: string;
  model: string;
  sdkName: string;
  sdkLicense: string;
  minDpi: number;
  templateFormat: "ISO_19794_2" | "ANSI_378" | "MINUTIAE_EMBEDDING_V1";
  attestationPublicKeyPem?: string;
}

export interface DedicatedScannerCaptureSubmission {
  sourceType: "dedicated_scanner" | "ordinary_camera" | "purpose_built_macro";
  vendor: string;
  model: string;
  templateFormat: "ISO_19794_2" | "ANSI_378" | "MINUTIAE_EMBEDDING_V1";
  /** Quality score (0..100) — NEVER sufficient as proof of liveness on its own */
  qualityScore: number;
  dpi: number;
  /** Cryptographic hash or canonical bytes of the captured frame/template for replay checks */
  captureDigestSha256: string;
  /** Independent hardware/server PAD evaluation result (mandatory) */
  padDecision: PadDecision;
  padModelVersion: string;
  /** Reader/SDK HMAC or asymmetric attestation signature */
  sdkSignature: string;
  nonce: string;
  timestampMs: number;
}

const ScannerCaptureSchema = z.object({
  sourceType: z.enum(["dedicated_scanner", "ordinary_camera", "purpose_built_macro"]),
  vendor: z.string().trim().min(1).max(100),
  model: z.string().trim().min(1).max(100),
  templateFormat: z.enum(["ISO_19794_2", "ANSI_378", "MINUTIAE_EMBEDDING_V1"]),
  qualityScore: z.number().min(0).max(100),
  dpi: z.number().min(50).max(4000),
  captureDigestSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  padDecision: z.enum([
    "LIVE_CONFIRMED",
    "INCONCLUSIVE",
    "PRESENTATION_ATTACK_SUSPECTED",
  ]),
  padModelVersion: z.string().trim().min(1).max(120),
  sdkSignature: z.string().trim().min(32).max(1024),
  nonce: z.string().trim().min(16).max(128),
  timestampMs: z.number().int().positive(),
});

const MIN_ACCEPTABLE_FINGERPRINT_QUALITY = 60;
const MIN_FORENSIC_RIDGE_DPI = 500;
const MAX_CAPTURE_AGE_MS = 60_000;
const REPLAY_TTL_MS = 30 * 60 * 1000;

/**
 * Default allowlist is intentionally EMPTY until a physical certified scanner &
 * audited vendor SDK are approved and provisioned for the election deployment.
 */
let configuredScannerAllowlist: AllowedScannerSpec[] = [];

export const DOCUMENTED_FINGERPRINT_PAD_LIMITATIONS: string[] = [
  "Silicone, gelatin, or latex 3D spoof replicas require hardware optical/multispectral or capacitive-impedance PAD",
  "Worn, dry, wet, injured, or elderly fingerprints can elevate Failure-to-Acquire (FTA) and FRR — supervised fallback MUST remain available",
  "A fingerprint image quality score (e.g. NFIQ) measures ridge clarity ONLY and is NEVER proof of liveness",
  "ISO/IEC 30107-3 compliance cannot be claimed without accredited independent evaluation of the specific scanner + PAD firmware",
];

export class FingerprintScannerService {
  static getAllowlist(): AllowedScannerSpec[] {
    return [...configuredScannerAllowlist];
  }

  /** Used only by explicit hardware provisioning or isolated tests */
  static setAllowlistForTesting(specs: AllowedScannerSpec[]): void {
    configuredScannerAllowlist = [...specs];
  }

  static isScannerSupported(vendor: string, model: string): AllowedScannerSpec | null {
    return (
      configuredScannerAllowlist.find(
        (s) =>
          s.vendor.toLowerCase() === vendor.trim().toLowerCase() &&
          s.model.toLowerCase() === model.trim().toLowerCase(),
      ) || null
    );
  }

  static signCaptureForHmacSdk(
    payload: Omit<DedicatedScannerCaptureSubmission, "sdkSignature">,
    sdkSecret: string,
  ): string {
    const canonical = [
      payload.sourceType,
      payload.vendor,
      payload.model,
      payload.templateFormat,
      payload.qualityScore,
      payload.dpi,
      payload.captureDigestSha256.toLowerCase(),
      payload.padDecision,
      payload.padModelVersion,
      payload.nonce,
      payload.timestampMs,
    ].join("|");
    return crypto
      .createHmac("sha256", sdkSecret)
      .update(canonical)
      .digest("hex");
  }

  /**
   * Validates a dedicated fingerprint scanner capture submission with strict
   * fail-closed rules for ordinary camera rejection, vendor/model allowlist,
   * SDK signature authentication, ridge DPI/quality, replay defense, and PAD.
   */
  static async validateScannerCapture(
    rawInput: unknown,
    options?: { expectedNonce?: string; sdkHmacSecret?: string },
  ): Promise<{
    accepted: boolean;
    code: string;
    message: string;
    padDecision: PadDecision;
    limitations: string[];
  }> {
    const parsed = ScannerCaptureSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw Object.assign(
        new Error("Malformed fingerprint scanner SDK response payload."),
        { status: 400, code: "MALFORMED_SDK_RESPONSE" },
      );
    }

    const input = parsed.data;

    // 1. Explicitly refuse ordinary cameras posing as fingerprint scanners
    if (input.sourceType === "ordinary_camera") {
      throw Object.assign(
        new Error(
          "Ordinary webcams and phone cameras cannot capture forensic fingerprint ridge detail (CAMERA_CAPTURE_UNSUPPORTED).",
        ),
        { status: 400, code: "CAMERA_CAPTURE_UNSUPPORTED" },
      );
    }

    // 2. Enforce certified hardware allowlist
    if (configuredScannerAllowlist.length === 0) {
      throw Object.assign(
        new Error(
          "No certified dedicated fingerprint scanner SDK is configured for this deployment.",
        ),
        { status: 503, code: "EXTERNAL_READER_REQUIRED" },
      );
    }

    const spec = this.isScannerSupported(input.vendor, input.model);
    if (!spec) {
      throw Object.assign(
        new Error(
          `Fingerprint scanner '${input.vendor} ${input.model}' is not on the approved hardware allowlist.`,
        ),
        { status: 403, code: "UNSUPPORTED_SCANNER_MODEL" },
      );
    }

    // 3. Validate template format & minimum optical ridge resolution (>= 500 DPI)
    if (input.templateFormat !== spec.templateFormat) {
      throw Object.assign(
        new Error("Scanner template format does not match certified specification."),
        { status: 400, code: "INCOMPATIBLE_TEMPLATE_FORMAT" },
      );
    }

    if (input.dpi < Math.max(MIN_FORENSIC_RIDGE_DPI, spec.minDpi)) {
      throw Object.assign(
        new Error(
          `Capture resolution (${input.dpi} DPI) is below minimum required ridge resolution (${Math.max(MIN_FORENSIC_RIDGE_DPI, spec.minDpi)} DPI).`,
        ),
        { status: 422, code: "INSUFFICIENT_RIDGE_RESOLUTION" },
      );
    }

    // 4. Verify nonce freshness & SDK signature authenticity
    if (options?.expectedNonce && input.nonce !== options.expectedNonce) {
      throw Object.assign(
        new Error("Fingerprint capture nonce mismatch."),
        { status: 403, code: "CAPTURE_NONCE_MISMATCH" },
      );
    }

    if (Math.abs(Date.now() - input.timestampMs) > MAX_CAPTURE_AGE_MS) {
      throw Object.assign(
        new Error("Fingerprint capture timestamp expired."),
        { status: 410, code: "CAPTURE_EXPIRED" },
      );
    }

    const secret =
      options?.sdkHmacSecret ||
      process.env.FINGERPRINT_SDK_HMAC_SECRET?.trim() ||
      "";
    if (!secret || secret.length < 32) {
      throw Object.assign(
        new Error("Fingerprint scanner SDK attestation secret is not configured."),
        { status: 503, code: "SCANNER_ATTESTATION_UNCONFIGURED" },
      );
    }

    const { sdkSignature, ...unsigned } = input;
    const expectedSig = this.signCaptureForHmacSdk(unsigned, secret);
    const sigA = Buffer.from(sdkSignature, "utf8");
    const sigB = Buffer.from(expectedSig, "utf8");
    if (sigA.length !== sigB.length || !crypto.timingSafeEqual(sigA, sigB)) {
      throw Object.assign(
        new Error("Fingerprint scanner SDK attestation signature is invalid."),
        { status: 403, code: "INVALID_SDK_SIGNATURE" },
      );
    }

    // 5. Reject replayed fingerprint captures across sessions
    const replayKey = `fp:${input.captureDigestSha256.toLowerCase()}`;
    if (await Database.hasReplayHash(replayKey)) {
      return {
        accepted: false,
        code: "REPLAYED_FINGERPRINT_CAPTURE",
        message: "Fingerprint capture matches a previously submitted scan (replay rejected).",
        padDecision: "PRESENTATION_ATTACK_SUSPECTED",
        limitations: DOCUMENTED_FINGERPRINT_PAD_LIMITATIONS,
      };
    }
    await Database.recordReplayHash(replayKey, REPLAY_TTL_MS);

    // 6. Enforce ridge quality gate (separate from PAD — quality alone is NEVER proof of liveness!)
    if (input.qualityScore < MIN_ACCEPTABLE_FINGERPRINT_QUALITY) {
      return {
        accepted: false,
        code: "POOR_FINGERPRINT_QUALITY",
        message:
          "Fingerprint image quality is too low (dry/wet/partial/worn ridge). Please clean sensor and retry, or use Face Verification / Supervised Alternative Verification.",
        padDecision: "INCONCLUSIVE",
        limitations: DOCUMENTED_FINGERPRINT_PAD_LIMITATIONS,
      };
    }

    // 7. Enforce independent hardware/server PAD verdict
    if (input.padDecision !== "LIVE_CONFIRMED") {
      return {
        accepted: false,
        code:
          input.padDecision === "PRESENTATION_ATTACK_SUSPECTED"
            ? "FINGERPRINT_PAD_REJECTED"
            : "FINGERPRINT_PAD_INCONCLUSIVE",
        message:
          input.padDecision === "PRESENTATION_ATTACK_SUSPECTED"
            ? "Presentation attack suspected on fingerprint scanner. Verification blocked."
            : "Fingerprint liveness was inconclusive. Please retry or use Supervised Alternative Verification.",
        padDecision: input.padDecision,
        limitations: DOCUMENTED_FINGERPRINT_PAD_LIMITATIONS,
      };
    }

    return {
      accepted: true,
      code: "FINGERPRINT_CAPTURE_VERIFIED",
      message: "Dedicated fingerprint scanner capture and PAD verified.",
      padDecision: "LIVE_CONFIRMED",
      limitations: DOCUMENTED_FINGERPRINT_PAD_LIMITATIONS,
    };
  }
}
