import crypto from "crypto";
import fs from "fs";
import http from "http";
import https from "https";
import { z } from "zod";
import type { SimilarityMetric } from "./biometricVault.service.js";
import type { SanitizedFrame } from "./frameSanitizer.service.js";

export type PadDecision =
  | "LIVE_CONFIRMED"
  | "INCONCLUSIVE"
  | "PRESENTATION_ATTACK_SUSPECTED";

export type ChallengeAction =
  | "turn_left"
  | "turn_right"
  | "blink_natural"
  | "pitch_nod";

export interface PadEvaluationResult {
  padModelId?: string;
  decision: PadDecision;
  padModelVersion: string;
  /** Independent PAD model spoof probability in [0, 1] when provided */
  spoofProbability: number | null;
  reasonCode: string;
  attackLimitations: string[];
}

export interface ProviderExtractedEmbedding {
  vector: number[];
  qualityScore: number;
  frameIndex: number;
}

export interface ProviderInspectionResult {
  providerName: string;
  authoritative: boolean;
  recognitionModelId: string;
  recognitionModelVersion: string;
  embeddingDim: number;
  metric: SimilarityMetric;
  perFrameFaceCounts: number[];
  detectionConfidence: number;
  poseSequenceVerified: boolean;
  qualityPassed: boolean;
  qualityReason?: string;
  padResult: PadEvaluationResult;
  embeddings: ProviderExtractedEmbedding[];
}

export interface BiometricProvider {
  readonly providerName: string;
  readonly isAuthoritative: boolean;
  inspectChallengeFrames(params: {
    challengeId: string;
    expectedActions: ChallengeAction[];
    frames: SanitizedFrame[];
  }): Promise<ProviderInspectionResult>;
}

/**
 * Documented attack limitations of webcam RGB PAD (Correction #6).
 * Standard 2D RGB webcams cannot guarantee 100% immunity against hyper-realistic 3D masks,
 * kernel-level virtual-camera neural reenactment, or live coercion/twin impersonation.
 */
export const DOCUMENTED_PAD_ATTACK_LIMITATIONS: string[] = [
  "Hyper-realistic 3D silicone masks (requires depth/IR hardware for strong resistance)",
  "Real-time virtual-camera frame injection paired with live deepfake / neural face reenactment",
  "Coercion or identical-twin live presentation",
  "Extreme low-light or motion-blurred webcams may elevate BPCER / INCONCLUSIVE outcomes",
];

const ProviderInspectionResponseSchema = z.object({
  challengeId: z.string().min(1).optional(),
  providerName: z.string().min(1).max(120).optional(),
  authoritative: z.boolean().optional(),
  recognitionModelId: z.string().min(1).max(120),
  recognitionModelVersion: z.string().min(1).max(120),
  embeddingDim: z.number().int().min(32).max(2048),
  metric: z.enum(["euclidean_l2", "cosine"]),
  perFrameFaceCounts: z.array(z.number().int().min(0).max(50)).min(1),
  detectionConfidence: z.number().min(0).max(1),
  poseSequenceVerified: z.boolean(),
  qualityPassed: z.boolean(),
  qualityReason: z.string().max(200).optional(),
  padResult: z.object({
    decision: z.enum([
      "LIVE_CONFIRMED",
      "INCONCLUSIVE",
      "PRESENTATION_ATTACK_SUSPECTED",
    ]),
    padModelVersion: z.string().min(1).max(120),
    spoofProbability: z.number().min(0).max(1).nullable(),
    reasonCode: z.string().min(1).max(120),
    attackLimitations: z.array(z.string().max(300)).optional(),
  }),
  embeddings: z.array(
    z.object({
      vector: z.array(z.number().finite()).min(32).max(2048),
      qualityScore: z.number().min(0).max(100),
      frameIndex: z.number().int().min(0),
    }),
  ),
});

/**
 * Default fail-closed provider when no Zone 3 biometric/PAD microservice is configured.
 * Refuses High-Assurance server-side verification rather than simulating liveness.
 */
export class UnconfiguredBiometricProvider implements BiometricProvider {
  readonly providerName = "unconfigured-fail-closed";
  readonly isAuthoritative = false;

  async inspectChallengeFrames(): Promise<ProviderInspectionResult> {
    throw Object.assign(
      new Error(
        "Server-side biometric & PAD provider is not configured (set BIOMETRIC_PROVIDER_URL and BIOMETRIC_PROVIDER_HMAC_SECRET). High-Assurance verification fails closed.",
      ),
      {
        status: 503,
        code: "BIOMETRIC_PROVIDER_UNCONFIGURED",
        retryable: false,
      },
    );
  }
}

export interface ExternalProviderMtlsConfig {
  certPem?: string;
  keyPem?: string;
  caPem?: string;
}

/**
 * Zone 3 External Biometric & PAD Provider HTTP/mTLS Client.
 *
 * Security controls (Stage D):
 *  - Enforces HTTPS + TLS 1.3 (with real mTLS cert/key/CA via Node `https` when configured)
 *  - Refuses HTTP 3xx redirects (no SSRF / HTTPS->HTTP downgrade)
 *  - Signs outbound requests with HMAC-SHA256 over `POST|/v1/inspect-challenge|timestamp|nonce|body`
 *  - Authenticates provider responses via mandatory HMAC-SHA256 `X-VoTex-Response-Signature`
 *    bound to `responseTimestamp|requestNonce|challengeId|rawBody` (timing-safe)
 *  - Strictly Zod-validates response schema & perFrameFaceCounts.length === frames.length
 *  - Never upgrades `authoritative: false` to `true`
 */
export class ExternalHttpBiometricProvider implements BiometricProvider {
  readonly providerName = "external-http-biometric-provider";
  readonly isAuthoritative = true;
  private endpointUrl: URL;
  private hmacSecret: string;
  private timeoutMs: number;
  private mtls?: ExternalProviderMtlsConfig;

  constructor(options: {
    endpoint: string;
    hmacSecret: string;
    timeoutMs?: number;
    mtls?: ExternalProviderMtlsConfig;
  }) {
    let parsed: URL;
    try {
      parsed = new URL(options.endpoint.replace(/\/+$/, ""));
    } catch {
      throw new Error("BIOMETRIC_PROVIDER_URL must be a valid URL.");
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error(
        "BIOMETRIC_PROVIDER_URL must not contain embedded credentials, query strings, or fragments.",
      );
    }
    if (
      process.env.NODE_ENV === "production" &&
      parsed.protocol !== "https:"
    ) {
      throw new Error("BIOMETRIC_PROVIDER_URL must use HTTPS/mTLS in production.");
    }
    if (
      process.env.NODE_ENV === "production" &&
      (!options.hmacSecret || options.hmacSecret.length < 32)
    ) {
      throw new Error(
        "BIOMETRIC_PROVIDER_HMAC_SECRET must be at least 32 characters in production.",
      );
    }

    this.endpointUrl = parsed;
    this.hmacSecret = options.hmacSecret;
    const envTimeout = Number(process.env.BIOMETRIC_PROVIDER_TIMEOUT_MS);
    this.timeoutMs =
      options.timeoutMs ??
      (Number.isFinite(envTimeout) && envTimeout >= 1000 && envTimeout <= 60000
        ? envTimeout
        : 15000);
    this.mtls = options.mtls;
  }

  private sendRequest(
    targetPath: string,
    headers: Record<string, string>,
    bodyStr: string,
  ): Promise<{
    statusCode: number;
    headers: http.IncomingHttpHeaders;
    body: string;
  }> {
    return new Promise((resolve, reject) => {
      const fullPath =
        `${this.endpointUrl.pathname.replace(/\/+$/, "")}${targetPath}` ||
        targetPath;
      const isHttps = this.endpointUrl.protocol === "https:";
      const reqOptions: https.RequestOptions = {
        protocol: this.endpointUrl.protocol,
        hostname: this.endpointUrl.hostname,
        port: this.endpointUrl.port
          ? Number(this.endpointUrl.port)
          : isHttps
            ? 443
            : 80,
        path: fullPath,
        method: "POST",
        headers: {
          ...headers,
          "Content-Length": Buffer.byteLength(bodyStr, "utf8").toString(),
        },
        timeout: this.timeoutMs,
        ...(isHttps
          ? {
              minVersion: "TLSv1.3",
              rejectUnauthorized: true,
              ...(this.mtls?.certPem ? { cert: this.mtls.certPem } : {}),
              ...(this.mtls?.keyPem ? { key: this.mtls.keyPem } : {}),
              ...(this.mtls?.caPem ? { ca: this.mtls.caPem } : {}),
            }
          : {}),
      };

      const transport = isHttps ? https : http;
      const req = transport.request(reqOptions, (res) => {
        const statusCode = res.statusCode || 0;
        // Explicitly refuse redirects (redirect: "error" semantics)
        if (statusCode >= 300 && statusCode < 400) {
          res.resume();
          reject(
            Object.assign(
              new Error("Zone 3 biometric provider attempted an HTTP redirect (rejected)."),
              { status: 502, code: "BIOMETRIC_PROVIDER_REDIRECT_REJECTED" },
            ),
          );
          return;
        }

        const chunks: Buffer[] = [];
        let totalLen = 0;
        const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
        res.on("data", (chunk: Buffer) => {
          totalLen += chunk.length;
          if (totalLen > MAX_RESPONSE_BYTES) {
            req.destroy();
            reject(
              Object.assign(
                new Error("Zone 3 biometric provider response exceeded maximum size."),
                { status: 502, code: "BIOMETRIC_PROVIDER_RESPONSE_TOO_LARGE" },
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({
            statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      });

      req.on("timeout", () => {
        req.destroy();
        reject(
          Object.assign(
            new Error("Zone 3 biometric provider request timed out."),
            { status: 504, code: "BIOMETRIC_PROVIDER_TIMEOUT", retryable: true },
          ),
        );
      });

      req.on("error", (err: any) => {
        if (err?.status) {
          reject(err);
          return;
        }
        reject(
          Object.assign(
            new Error("Zone 3 biometric provider is unreachable."),
            { status: 503, code: "BIOMETRIC_PROVIDER_UNAVAILABLE", retryable: true },
          ),
        );
      });

      req.write(bodyStr, "utf8");
      req.end();
    });
  }

  async inspectChallengeFrames(params: {
    challengeId: string;
    expectedActions: ChallengeAction[];
    frames: SanitizedFrame[];
  }): Promise<ProviderInspectionResult> {
    const requestPath = "/v1/inspect-challenge";
    const timestamp = Date.now().toString();
    const requestNonce = crypto.randomBytes(16).toString("hex");
    const payloadObj = {
      challengeId: params.challengeId,
      requestNonce,
      expectedActions: params.expectedActions,
      frames: params.frames.map((f) => ({
        index: f.index,
        width: f.width,
        height: f.height,
        sha256: f.sha256,
        pixelSha256: f.pixelSha256,
        jpegBase64: f.sanitizedBuffer.toString("base64"),
      })),
    };
    const bodyStr = JSON.stringify(payloadObj);
    const sig = crypto
      .createHmac("sha256", this.hmacSecret)
      .update(`POST|${requestPath}|${timestamp}|${requestNonce}|${bodyStr}`)
      .digest("hex");

    const response = await this.sendRequest(
      requestPath,
      {
        "Content-Type": "application/json",
        "X-VoTex-Timestamp": timestamp,
        "X-VoTex-Nonce": requestNonce,
        "X-VoTex-Signature": sig,
      },
      bodyStr,
    );

    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw Object.assign(
        new Error(`Zone 3 biometric provider error (HTTP ${response.statusCode}).`),
        { status: 502, code: "BIOMETRIC_PROVIDER_ERROR" },
      );
    }

    // MANDATORY response authentication: verify HMAC-SHA256 bound to requestNonce + challengeId + rawBody
    const respSig = String(response.headers["x-votex-response-signature"] || "").trim();
    const respTs = String(response.headers["x-votex-response-timestamp"] || "").trim();
    const respTsNum = Number(respTs);
    const maxSkewMs = 60_000;

    if (
      !respSig ||
      !respTs ||
      !Number.isFinite(respTsNum) ||
      Math.abs(Date.now() - respTsNum) > maxSkewMs
    ) {
      throw Object.assign(
        new Error("Zone 3 biometric provider response missing valid authentication headers."),
        { status: 502, code: "PROVIDER_RESPONSE_UNAUTHENTICATED" },
      );
    }

    const expectedRespSig = crypto
      .createHmac("sha256", this.hmacSecret)
      .update(`${respTs}|${requestNonce}|${params.challengeId}|${response.body}`)
      .digest("hex");

    const actualSigBuf = Buffer.from(respSig, "utf8");
    const expectedSigBuf = Buffer.from(expectedRespSig, "utf8");
    if (
      actualSigBuf.length !== expectedSigBuf.length ||
      !crypto.timingSafeEqual(actualSigBuf, expectedSigBuf)
    ) {
      throw Object.assign(
        new Error("Zone 3 biometric provider response HMAC signature verification failed."),
        { status: 502, code: "PROVIDER_RESPONSE_SIGNATURE_INVALID" },
      );
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(response.body);
    } catch {
      throw Object.assign(
        new Error("Zone 3 biometric provider returned malformed JSON."),
        { status: 502, code: "PROVIDER_RESPONSE_INVALID" },
      );
    }

    const parsed = ProviderInspectionResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw Object.assign(
        new Error("Zone 3 biometric provider response failed strict schema validation."),
        { status: 502, code: "PROVIDER_RESPONSE_INVALID" },
      );
    }

    const data = parsed.data;
    if (data.challengeId && data.challengeId !== params.challengeId) {
      throw Object.assign(
        new Error("Zone 3 biometric provider response challengeId mismatch."),
        { status: 502, code: "PROVIDER_CHALLENGE_MISMATCH" },
      );
    }

    if (data.perFrameFaceCounts.length !== params.frames.length) {
      throw Object.assign(
        new Error(
          "Zone 3 biometric provider perFrameFaceCounts length does not match submitted frame count.",
        ),
        { status: 502, code: "PROVIDER_FRAME_COUNT_MISMATCH" },
      );
    }

    for (const emb of data.embeddings) {
      if (emb.vector.length !== data.embeddingDim) {
        throw Object.assign(
          new Error("Zone 3 biometric provider embedding dimension mismatch."),
          { status: 502, code: "PROVIDER_EMBEDDING_DIM_MISMATCH" },
        );
      }
    }

    return {
      providerName: data.providerName || this.providerName,
      // Respect explicit false from provider; never force authoritative: true!
      authoritative: data.authoritative !== false,
      recognitionModelId: data.recognitionModelId,
      recognitionModelVersion: data.recognitionModelVersion,
      embeddingDim: data.embeddingDim,
      metric: data.metric,
      perFrameFaceCounts: data.perFrameFaceCounts,
      detectionConfidence: data.detectionConfidence,
      poseSequenceVerified: data.poseSequenceVerified,
      qualityPassed: data.qualityPassed,
      qualityReason: data.qualityReason,
      padResult: {
        decision: data.padResult.decision,
        padModelVersion: data.padResult.padModelVersion,
        spoofProbability: data.padResult.spoofProbability,
        reasonCode: data.padResult.reasonCode,
        attackLimitations:
          data.padResult.attackLimitations &&
          data.padResult.attackLimitations.length > 0
            ? data.padResult.attackLimitations
            : DOCUMENTED_PAD_ATTACK_LIMITATIONS,
      },
      embeddings: data.embeddings,
    };
  }
}

let activeBiometricProvider: BiometricProvider | null = null;

function loadOptionalMtlsFromEnv(): ExternalProviderMtlsConfig | undefined {
  const certPath = process.env.BIOMETRIC_PROVIDER_MTLS_CERT_PATH?.trim();
  const keyPath = process.env.BIOMETRIC_PROVIDER_MTLS_KEY_PATH?.trim();
  const caPath = process.env.BIOMETRIC_PROVIDER_MTLS_CA_PATH?.trim();
  if (!certPath && !keyPath && !caPath) return undefined;
  return {
    certPem: certPath ? fs.readFileSync(certPath, "utf8") : undefined,
    keyPem: keyPath ? fs.readFileSync(keyPath, "utf8") : undefined,
    caPem: caPath ? fs.readFileSync(caPath, "utf8") : undefined,
  };
}

export function getBiometricProvider(): BiometricProvider {
  if (activeBiometricProvider) return activeBiometricProvider;
  const endpoint = process.env.BIOMETRIC_PROVIDER_URL?.trim();
  const secret = process.env.BIOMETRIC_PROVIDER_HMAC_SECRET?.trim();
  if (endpoint && secret) {
    activeBiometricProvider = new ExternalHttpBiometricProvider({
      endpoint,
      hmacSecret: secret,
      mtls: loadOptionalMtlsFromEnv(),
    });
    return activeBiometricProvider;
  }
  return new UnconfiguredBiometricProvider();
}

export function setBiometricProvider(provider: BiometricProvider | null): void {
  activeBiometricProvider = provider;
}
