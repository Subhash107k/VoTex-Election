import crypto from "crypto";
import fs from "fs";
import path from "path";
import type { SimilarityMetric } from "./biometricVault.service.js";
import type { AggregationStrategy } from "./embeddingAggregator.js";

export interface ModelArtifactPin {
  path: string;
  bytes: number;
  sha256: string;
}

export interface RegisteredModelEntry {
  modelId: string;
  modelVersion: string;
  role: string;
  authoritativeForHighAssurance: boolean;
  embeddingDim?: number;
  metric?: SimilarityMetric;
  normalizeBeforeCompare?: boolean;
  codeLicense: string;
  weightsLicense: string;
  trainingDataProvenance: string;
  artifacts: ModelArtifactPin[];
}

export interface ModelRegistryFile {
  schemaVersion: string;
  updatedAt: string;
  models: RegisteredModelEntry[];
  externalServerCandidates?: Array<Record<string, unknown>>;
}

export interface BiometricCalibrationConfig {
  schemaVersion: string;
  calibrationVersion: string;
  calibrationStatus: "uncalibrated_hypothesis" | "calibrated_verified";
  datasetId: string | null;
  evaluatedAt: string | null;
  warning: string;
  capture: {
    frameSamplingIntervalMs: number;
    mobileFrameSamplingIntervalMs: number;
    trackerMinIoU: number;
    trackerEmaAlpha: number;
    stableFramesRequired: number;
    minInterOcularPx: number;
    faceWidthRatioMin: number;
    faceWidthRatioMax: number;
    centerToleranceRatio: number;
    maxYawDeg: number;
    maxPitchDeg: number;
    maxRollDeg: number;
    laplacianBlurVarianceMin: number;
    brightnessMeanMin: number;
    brightnessMeanMax: number;
    highlightClipRatioMax: number;
    naturalBlinkDurationMinMs: number;
    naturalBlinkDurationMaxMs: number;
  };
  matching: {
    activeModelId: string;
    activeModelVersion: string;
    aggregationStrategy: AggregationStrategy;
    euclideanMaxDistanceBySecurityLevel: Record<string, number>;
    cosineMinSimilarityBySecurityLevel: Record<string, number>;
  };
  pad: {
    maxSpoofProbability: number;
    inconclusiveBand: [number, number];
    challengeTtlSeconds: number;
    minChallengeDurationMs: number;
    actionsRequiredBySecurityLevel: Record<string, number>;
    maxFramesPerSubmission: number;
    maxFrameBytes: number;
    maxTotalPayloadBytes: number;
    minFrameWidth: number;
    minFrameHeight: number;
    maxFrameWidth: number;
    maxFrameHeight: number;
  };
}

export interface ModelIntegrityReport {
  valid: boolean;
  checkedFiles: number;
  failures: Array<{
    modelVersion: string;
    path: string;
    reason: string;
  }>;
}

const DEFAULT_ROOT = process.cwd();
let cachedRegistry: ModelRegistryFile | null = null;
let cachedCalibration: BiometricCalibrationConfig | null = null;

export class ModelRegistryService {
  static loadRegistry(rootDir: string = DEFAULT_ROOT): ModelRegistryFile {
    if (cachedRegistry && rootDir === DEFAULT_ROOT) return cachedRegistry;
    const filePath = path.join(rootDir, "config", "modelRegistry.json");
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as ModelRegistryFile;
    if (rootDir === DEFAULT_ROOT) cachedRegistry = parsed;
    return parsed;
  }

  static loadCalibration(rootDir: string = DEFAULT_ROOT): BiometricCalibrationConfig {
    if (cachedCalibration && rootDir === DEFAULT_ROOT) return cachedCalibration;
    const filePath = path.join(rootDir, "config", "biometricCalibration.json");
    const parsed = JSON.parse(
      fs.readFileSync(filePath, "utf8"),
    ) as BiometricCalibrationConfig;
    if (rootDir === DEFAULT_ROOT) cachedCalibration = parsed;
    return parsed;
  }

  static clearCache(): void {
    cachedRegistry = null;
    cachedCalibration = null;
  }

  static verifyLocalModelArtifacts(
    rootDir: string = DEFAULT_ROOT,
    registry: ModelRegistryFile = this.loadRegistry(rootDir),
  ): ModelIntegrityReport {
    const failures: ModelIntegrityReport["failures"] = [];
    let checkedFiles = 0;

    for (const model of registry.models) {
      for (const artifact of model.artifacts || []) {
        checkedFiles += 1;
        const absPath = path.resolve(rootDir, artifact.path);
        if (!fs.existsSync(absPath)) {
          failures.push({
            modelVersion: model.modelVersion,
            path: artifact.path,
            reason: "Artifact file missing on disk.",
          });
          continue;
        }
        const buf = fs.readFileSync(absPath);
        if (buf.length !== artifact.bytes) {
          failures.push({
            modelVersion: model.modelVersion,
            path: artifact.path,
            reason: `Byte size mismatch: expected ${artifact.bytes}, got ${buf.length}.`,
          });
          continue;
        }
        const digest = crypto.createHash("sha256").update(buf).digest("hex");
        if (digest !== artifact.sha256.toLowerCase()) {
          failures.push({
            modelVersion: model.modelVersion,
            path: artifact.path,
            reason: `SHA-256 mismatch: expected ${artifact.sha256}, got ${digest}.`,
          });
        }
      }
    }

    return {
      valid: failures.length === 0,
      checkedFiles,
      failures,
    };
  }

  static assertModelIntegrityOrThrow(rootDir: string = DEFAULT_ROOT): ModelIntegrityReport {
    const report = this.verifyLocalModelArtifacts(rootDir);
    if (!report.valid) {
      const details = report.failures
        .map((f) => `${f.modelVersion} (${f.path}): ${f.reason}`)
        .join("; ");
      throw new Error(`Biometric model SHA-256 integrity check failed: ${details}`);
    }
    return report;
  }

  static getActiveRecognitionSpec(rootDir: string = DEFAULT_ROOT): {
    modelId: string;
    modelVersion: string;
    embeddingDim: number;
    metric: SimilarityMetric;
    normalizeBeforeCompare: boolean;
    authoritativeForHighAssurance: boolean;
  } {
    const calibration = this.loadCalibration(rootDir);
    const registry = this.loadRegistry(rootDir);
    const envModelVersion = process.env.BIOMETRIC_ACTIVE_MODEL_VERSION?.trim();
    const targetVersion = envModelVersion || calibration.matching.activeModelVersion;
    const found = registry.models.find((m) => m.modelVersion === targetVersion);
    if (found) {
      return {
        modelId: found.modelId,
        modelVersion: found.modelVersion,
        embeddingDim: found.embeddingDim || 128,
        metric: found.metric || "euclidean_l2",
        normalizeBeforeCompare: Boolean(found.normalizeBeforeCompare),
        authoritativeForHighAssurance: Boolean(found.authoritativeForHighAssurance),
      };
    }
    // External Zone 3 model configured via env (e.g. opencv-zoo-sface-2021dec)
    return {
      modelId: process.env.BIOMETRIC_ACTIVE_MODEL_ID?.trim() || targetVersion,
      modelVersion: targetVersion,
      embeddingDim: Number(process.env.BIOMETRIC_ACTIVE_EMBEDDING_DIM || 128),
      metric:
        process.env.BIOMETRIC_ACTIVE_METRIC === "cosine"
          ? "cosine"
          : "euclidean_l2",
      normalizeBeforeCompare: process.env.BIOMETRIC_ACTIVE_METRIC === "cosine",
      authoritativeForHighAssurance: Boolean(process.env.BIOMETRIC_PROVIDER_URL?.trim()),
    };
  }

  static getMatchThresholdForLevel(
    securityLevel: string = "STANDARD",
    metric: SimilarityMetric = "euclidean_l2",
    rootDir: string = DEFAULT_ROOT,
  ): {
    threshold: number;
    metric: SimilarityMetric;
    calibrationVersion: string;
    calibrationStatus: "uncalibrated_hypothesis" | "calibrated_verified";
  } {
    const calibration = this.loadCalibration(rootDir);
    const levelKey = securityLevel.toUpperCase();

    if (metric === "cosine") {
      const envCos = Number(process.env.FACE_MATCH_MIN_COSINE);
      const base =
        calibration.matching.cosineMinSimilarityBySecurityLevel[levelKey] ??
        calibration.matching.cosineMinSimilarityBySecurityLevel.STANDARD ??
        0.58;
      const threshold =
        Number.isFinite(envCos) && envCos >= 0.2 && envCos <= 0.99 ? envCos : base;
      return {
        threshold,
        metric,
        calibrationVersion: calibration.calibrationVersion,
        calibrationStatus: calibration.calibrationStatus,
      };
    }

    const envMaxDist = Number(process.env.FACE_MATCH_MAX_DISTANCE);
    const base =
      calibration.matching.euclideanMaxDistanceBySecurityLevel[levelKey] ??
      calibration.matching.euclideanMaxDistanceBySecurityLevel.STANDARD ??
      0.5;
    const threshold =
      Number.isFinite(envMaxDist) && envMaxDist >= 0.15 && envMaxDist <= 0.85
        ? envMaxDist
        : base;
    return {
      threshold,
      metric,
      calibrationVersion: calibration.calibrationVersion,
      calibrationStatus: calibration.calibrationStatus,
    };
  }
}
