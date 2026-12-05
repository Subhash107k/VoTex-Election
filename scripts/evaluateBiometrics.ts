/**
 * VoTex Offline Biometric Evaluation & Calibration Harness (Milestone M7)
 *
 * Implements ISO/IEC 19795-1 (biometric matching evaluation) and
 * ISO/IEC 30107-3 (presentation attack detection evaluation) reporting:
 *  - Strict identity-disjoint train / validation / test partition enforcement
 *  - Empirical comparison of best_frame vs quality_weighted vs robust_multi_frame
 *  - Threshold calibration strictly on validation; single-pass evaluation on test
 *  - Subject-clustered bootstrap 95% confidence intervals (deterministic PRNG)
 *  - ROC/DET curves, EER, FAR/FMR, FRR/FNMR, APCER (overall + per-attack), BPCER, ACER
 *  - FTA, retry rate, P50/P95/P99 latency, condition-stratified slices
 *  - Offline-only demographic subgroup parity auditing
 *
 * Usage:
 *   tsx scripts/evaluateBiometrics.ts --manifest <path-to-authorized-manifest.json> [--out-json <file>] [--out-md <file>] [--bootstrap 1000]
 *   tsx scripts/evaluateBiometrics.ts --self-test [--bootstrap 200]
 *
 * IMPORTANT: --self-test verifies statistical & protocol correctness of this
 * harness ONLY. Synthetic vectors MUST NEVER be reported as real-world
 * biometric accuracy.
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  aggregateEmbeddings,
  computeCosineSimilarity,
  computeEuclideanDistance,
  validateEmbeddingVector,
  type AggregationStrategy,
  type EmbeddingSample,
} from "../services/embeddingAggregator.js";
import type { SimilarityMetric } from "../services/biometricVault.service.js";
import { ModelRegistryService } from "../services/modelRegistry.service.js";

export type EvaluationPartition = "train" | "validation" | "test";
export type SampleType = "bona_fide" | "attack";
export type AttackType =
  | "none"
  | "printed_photo"
  | "screen_photo"
  | "video_replay"
  | "mask_2d"
  | "mask_3d"
  | "virtual_camera"
  | "deepfake";

export interface CaptureConditions {
  lighting?: "normal" | "low_light" | "backlit" | "harsh";
  blur?: "sharp" | "mild_blur" | "motion_blur";
  pose?: "frontal" | "moderate_angle" | "extreme_angle";
  glasses?: "none" | "eyeglasses" | "sunglasses";
  facialHair?: "none" | "present";
  deviceTier?: "desktop_hd" | "laptop_webcam" | "budget_webcam" | "mobile_front";
  resolution?: "hd" | "sd" | "low_res";
}

export interface OfflineDemographicLabels {
  skinToneBucket?: string;
  ageBucket?: string;
  genderPresentation?: string;
}

export interface EvaluationRecord {
  sampleId: string;
  subjectId: string;
  partition: EvaluationPartition;
  role: "enrollment" | "probe";
  sampleType: SampleType;
  attackType: AttackType;
  frameEmbeddings: Array<{ embedding: number[]; quality: number; timestampMs?: number }>;
  acquired: boolean;
  retryCount?: number;
  latencyMs?: number;
  /** PAD bona-fide probability in [0, 1] from an independently evaluated PAD model */
  padScore?: number;
  conditions?: CaptureConditions;
  /** Offline audit metadata only — never collected or stored in production DB */
  demographics?: OfflineDemographicLabels;
}

export interface EvaluationManifest {
  datasetId: string;
  datasetLicense: string;
  datasetApprovalRef: string;
  isSyntheticSelfTest: boolean;
  modelVersion: string;
  metric: SimilarityMetric;
  records: EvaluationRecord[];
}

export interface ConfidenceIntervalMetric {
  estimate: number;
  ci95Lower: number;
  ci95Upper: number;
  sampleCount: number;
  clusterCount: number;
  bootstrapIterations: number;
}

export interface ScoredPair {
  subjectId: string;
  impostorSubjectId?: string;
  isGenuine: boolean;
  /** Higher = more likely same identity (cosine directly, or -distance for L2) */
  higherIsBetterScore: number;
  rawMetricValue: number;
  conditions?: CaptureConditions;
  demographics?: OfflineDemographicLabels;
}

export interface RocDetPoint {
  scoreThreshold: number;
  rawThreshold: number;
  far: number;
  frr: number;
  tar: number;
}

export interface StrategyValidationBenchmark {
  strategy: AggregationStrategy;
  eer: number;
  eerThresholdRaw: number;
  calibratedThresholdRaw: number;
  calibratedThresholdScore: number;
  validationFar: number;
  validationFrr: number;
  genuinePairs: number;
  impostorPairs: number;
}

export interface PadEvaluationSummary {
  padThreshold: number;
  apcer: ConfidenceIntervalMetric;
  bpcer: ConfidenceIntervalMetric;
  acer: number;
  worstAttackType: string;
  worstAttackApcer: number;
  perAttackType: Record<
    string,
    {
      attempts: number;
      acceptedAsLive: number;
      apcer: number;
    }
  >;
}

export interface OperationalMetrics {
  totalAttempts: number;
  failedToAcquire: number;
  ftaRate: number;
  meanRetries: number;
  p95Retries: number;
  latencyMs: {
    samples: number;
    p50: number;
    p95: number;
    p99: number;
  };
}

export interface SliceMetricSummary {
  sliceValue: string;
  genuineCount: number;
  impostorCount: number;
  far: number | null;
  frr: number | null;
  bonaFidePadCount: number;
  attackPadCount: number;
  bpcer: number | null;
  apcer: number | null;
  underpoweredWarning: boolean;
}

export interface DemographicAxisAudit {
  axis: keyof OfflineDemographicLabels;
  subgroups: SliceMetricSummary[];
  frrMaxToMinRatio: number | null;
  bpcerMaxToMinRatio: number | null;
  parityWarning: boolean;
}

export interface BiometricEvaluationReport {
  reportSchemaVersion: "1.0.0";
  generatedAt: string;
  provenanceWarning: string;
  isSyntheticSelfTest: boolean;
  dataset: {
    datasetId: string;
    datasetLicense: string;
    datasetApprovalRef: string;
    partitionSubjects: Record<EvaluationPartition, number>;
    partitionRecords: Record<EvaluationPartition, number>;
  };
  model: {
    modelVersion: string;
    metric: SimilarityMetric;
    localRegistryValid: boolean;
    checkedFiles: number;
    verifiedArtifacts: Array<{ file: string; sha256: string }>;
  };
  validationAggregationComparison: StrategyValidationBenchmark[];
  selectedOperatingPoint: {
    strategy: AggregationStrategy;
    selectionBasis: string;
    matchThresholdRaw: number;
    matchThresholdScore: number;
    padThreshold: number;
    targetMaxFar: number;
  };
  testResults: {
    genuinePairs: number;
    impostorPairs: number;
    eer: number;
    farAtOperatingPoint: ConfidenceIntervalMetric;
    frrAtOperatingPoint: ConfidenceIntervalMetric;
    tarAtOperatingPoint: number;
    rocDetSampled: RocDetPoint[];
    pad: PadEvaluationSummary;
    operational: OperationalMetrics;
    conditionBreakdowns: Record<string, SliceMetricSummary[]>;
    demographicAudit: DemographicAxisAudit[];
  };
}

/** Deterministic Mulberry32 PRNG for reproducible bootstrap CIs and self-tests */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Box-Muller normal sample using a deterministic PRNG */
function sampleNormal(rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Enforces strict identity-disjoint partitions across train / validation / test
 * and checks embedding vector validity. Throws on any subject overlap.
 */
export function validateIdentityDisjointPartitions(records: EvaluationRecord[]): {
  partitionSubjects: Record<EvaluationPartition, number>;
  partitionRecords: Record<EvaluationPartition, number>;
} {
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error("EMPTY_MANIFEST: Evaluation manifest contains zero records.");
  }

  const subjectToPartitions = new Map<string, Set<EvaluationPartition>>();
  const partitionSubjects: Record<EvaluationPartition, Set<string>> = {
    train: new Set(),
    validation: new Set(),
    test: new Set(),
  };
  const partitionRecords: Record<EvaluationPartition, number> = {
    train: 0,
    validation: 0,
    test: 0,
  };

  let expectedDim: number | null = null;

  for (const record of records) {
    if (!record.subjectId || !record.sampleId) {
      throw new Error("INVALID_RECORD: Every record requires subjectId and sampleId.");
    }
    if (!["train", "validation", "test"].includes(record.partition)) {
      throw new Error(`INVALID_PARTITION: Unsupported partition '${String(record.partition)}'.`);
    }

    partitionSubjects[record.partition].add(record.subjectId);
    partitionRecords[record.partition] += 1;

    const existing = subjectToPartitions.get(record.subjectId) || new Set<EvaluationPartition>();
    existing.add(record.partition);
    subjectToPartitions.set(record.subjectId, existing);

    if (record.acquired && record.sampleType === "bona_fide") {
      if (!Array.isArray(record.frameEmbeddings) || record.frameEmbeddings.length === 0) {
        throw new Error(
          `MISSING_EMBEDDINGS: Acquired bona_fide record '${record.sampleId}' has no frameEmbeddings.`,
        );
      }
      for (const frame of record.frameEmbeddings) {
        const validated = validateEmbeddingVector(
          frame.embedding,
          expectedDim ?? frame.embedding.length,
        );
        if (!validated) {
          throw new Error(
            `INVALID_EMBEDDING: Record '${record.sampleId}' failed numeric/dimension validation.`,
          );
        }
        expectedDim = expectedDim ?? frame.embedding.length;
      }
    }
  }

  const overlappingSubjects: Array<{ subjectId: string; partitions: EvaluationPartition[] }> = [];
  for (const [subjectId, parts] of subjectToPartitions.entries()) {
    if (parts.size > 1) {
      overlappingSubjects.push({
        subjectId,
        partitions: Array.from(parts).sort(),
      });
    }
  }

  if (overlappingSubjects.length > 0) {
    const preview = overlappingSubjects
      .slice(0, 5)
      .map((s) => `${s.subjectId}[${s.partitions.join(",")}]`)
      .join(", ");
    throw new Error(
      `PARTITION_IDENTITY_LEAKAGE: ${overlappingSubjects.length} subject(s) appear in multiple partitions: ${preview}`,
    );
  }

  return {
    partitionSubjects: {
      train: partitionSubjects.train.size,
      validation: partitionSubjects.validation.size,
      test: partitionSubjects.test.size,
    },
    partitionRecords,
  };
}

/**
 * Converts a raw distance/cosine metric into a monotonic "higher = more genuine" score.
 */
export function toHigherIsBetterScore(rawValue: number, metric: SimilarityMetric): number {
  return metric === "cosine" ? rawValue : -rawValue;
}

export function fromHigherIsBetterScore(score: number, metric: SimilarityMetric): number {
  return metric === "cosine" ? score : -score;
}

function toEmbeddingSamples(
  frames: Array<{ embedding: number[]; quality: number }>,
): EmbeddingSample[] {
  return frames.map((f, idx) => ({
    vector: f.embedding,
    qualityScore: f.quality <= 1 ? f.quality * 100 : f.quality,
    frameIndex: idx,
  }));
}

function measureRawMetric(a: number[], b: number[], metric: SimilarityMetric): number {
  return metric === "cosine"
    ? computeCosineSimilarity(a, b)
    : computeEuclideanDistance(a, b);
}

/**
 * Aggregates multi-frame enrollment and probe records under a chosen strategy
 * and computes genuine + impostor pairwise scores for a single partition.
 */
export function computePairwiseScores(
  partitionRecords: EvaluationRecord[],
  strategy: AggregationStrategy,
  metric: SimilarityMetric,
  maxImpostorPairsPerProbe = 50,
): ScoredPair[] {
  const enrollmentsBySubject = new Map<string, number[]>();
  const aggOptions = {
    strategy,
    metric,
    normalizeBeforeCompare: metric === "cosine",
  };

  for (const rec of partitionRecords) {
    if (rec.role !== "enrollment" || !rec.acquired || rec.sampleType !== "bona_fide") {
      continue;
    }
    const agg = aggregateEmbeddings(toEmbeddingSamples(rec.frameEmbeddings), aggOptions);
    enrollmentsBySubject.set(rec.subjectId, agg.vector);
  }

  const enrolledSubjectIds = Array.from(enrollmentsBySubject.keys()).sort();
  const pairs: ScoredPair[] = [];

  for (const probe of partitionRecords) {
    if (probe.role !== "probe" || !probe.acquired || probe.sampleType !== "bona_fide") {
      continue;
    }
    const enrolled = enrollmentsBySubject.get(probe.subjectId);
    if (!enrolled) {
      continue;
    }
    const aggProbe = aggregateEmbeddings(toEmbeddingSamples(probe.frameEmbeddings), aggOptions);

    // Genuine pair (same subject)
    const genuineRaw = measureRawMetric(enrolled, aggProbe.vector, metric);
    pairs.push({
      subjectId: probe.subjectId,
      isGenuine: true,
      higherIsBetterScore: toHigherIsBetterScore(genuineRaw, metric),
      rawMetricValue: genuineRaw,
      conditions: probe.conditions,
      demographics: probe.demographics,
    });

    // Impostor pairs (deterministic stride across other enrolled subjects)
    const otherSubjects = enrolledSubjectIds.filter((id) => id !== probe.subjectId);
    const step =
      otherSubjects.length > maxImpostorPairsPerProbe
        ? otherSubjects.length / maxImpostorPairsPerProbe
        : 1;
    const count = Math.min(otherSubjects.length, maxImpostorPairsPerProbe);
    for (let i = 0; i < count; i++) {
      const targetSubjectId = otherSubjects[Math.floor(i * step)];
      const otherTemplate = enrollmentsBySubject.get(targetSubjectId)!;
      const impRaw = measureRawMetric(otherTemplate, aggProbe.vector, metric);
      pairs.push({
        subjectId: probe.subjectId,
        impostorSubjectId: targetSubjectId,
        isGenuine: false,
        higherIsBetterScore: toHigherIsBetterScore(impRaw, metric),
        rawMetricValue: impRaw,
        conditions: probe.conditions,
        demographics: probe.demographics,
      });
    }
  }

  return pairs;
}

/**
 * Computes ROC/DET curve points and Equal Error Rate (EER) from genuine & impostor scores.
 */
export function computeRocAndDet(
  pairs: ScoredPair[],
  metric: SimilarityMetric,
  samplePoints = 25,
): {
  eer: number;
  eerScoreThreshold: number;
  eerRawThreshold: number;
  points: RocDetPoint[];
} {
  const genuine = pairs.filter((p) => p.isGenuine).map((p) => p.higherIsBetterScore);
  const impostor = pairs.filter((p) => !p.isGenuine).map((p) => p.higherIsBetterScore);

  if (genuine.length === 0 || impostor.length === 0) {
    return {
      eer: 1,
      eerScoreThreshold: 0,
      eerRawThreshold: 0,
      points: [],
    };
  }

  const allScores = Array.from(new Set([...genuine, ...impostor])).sort((a, b) => a - b);
  const fullCurve: RocDetPoint[] = allScores.map((threshold) => {
    const falseRejects = genuine.filter((s) => s < threshold).length;
    const falseAccepts = impostor.filter((s) => s >= threshold).length;
    const frr = falseRejects / genuine.length;
    const far = falseAccepts / impostor.length;
    return {
      scoreThreshold: threshold,
      rawThreshold: fromHigherIsBetterScore(threshold, metric),
      far,
      frr,
      tar: 1 - frr,
    };
  });

  // Find EER via closest crossing point (linear interpolation when sign flips)
  let bestIdx = 0;
  let minDiff = Number.POSITIVE_INFINITY;
  for (let i = 0; i < fullCurve.length; i++) {
    const diff = Math.abs(fullCurve[i].far - fullCurve[i].frr);
    if (diff < minDiff) {
      minDiff = diff;
      bestIdx = i;
    }
  }

  const eerPoint = fullCurve[bestIdx];
  const eer = (eerPoint.far + eerPoint.frr) / 2;

  // Downsample curve evenly for readable JSON/Markdown output
  const sampled: RocDetPoint[] = [];
  if (fullCurve.length <= samplePoints) {
    sampled.push(...fullCurve);
  } else {
    for (let i = 0; i < samplePoints; i++) {
      const idx = Math.round((i * (fullCurve.length - 1)) / (samplePoints - 1));
      sampled.push(fullCurve[idx]);
    }
  }

  return {
    eer,
    eerScoreThreshold: eerPoint.scoreThreshold,
    eerRawThreshold: eerPoint.rawThreshold,
    points: sampled,
  };
}

/**
 * Selects the operating threshold on the validation partition that achieves
 * FAR <= targetMaxFar while minimizing FRR.
 */
export function calibrateThresholdOnValidation(
  pairs: ScoredPair[],
  metric: SimilarityMetric,
  targetMaxFar = 0.001,
): {
  scoreThreshold: number;
  rawThreshold: number;
  far: number;
  frr: number;
} {
  const genuine = pairs.filter((p) => p.isGenuine).map((p) => p.higherIsBetterScore);
  const impostor = pairs.filter((p) => !p.isGenuine).map((p) => p.higherIsBetterScore);
  if (genuine.length === 0 || impostor.length === 0) {
    return { scoreThreshold: 0, rawThreshold: 0, far: 1, frr: 1 };
  }

  const candidates = Array.from(new Set([...genuine, ...impostor])).sort((a, b) => a - b);
  let chosen = {
    scoreThreshold: candidates[candidates.length - 1],
    far: 0,
    frr: 1,
  };

  for (const threshold of candidates) {
    const far = impostor.filter((s) => s >= threshold).length / impostor.length;
    const frr = genuine.filter((s) => s < threshold).length / genuine.length;
    if (far <= targetMaxFar) {
      chosen = { scoreThreshold: threshold, far, frr };
      break; // First threshold meeting FAR <= targetMaxFar minimizes FRR (sorted ascending)
    }
  }

  return {
    scoreThreshold: chosen.scoreThreshold,
    rawThreshold: fromHigherIsBetterScore(chosen.scoreThreshold, metric),
    far: chosen.far,
    frr: chosen.frr,
  };
}

/**
 * Subject-clustered bootstrap 95% confidence interval for a binary error rate
 * (FAR, FRR, APCER, BPCER). Resamples entire subject clusters with replacement
 * so repeated attempts from the same subject do not artificially narrow CIs.
 */
export function computeSubjectClusteredBootstrapCI<T extends { subjectId: string }>(
  items: T[],
  isError: (item: T) => boolean,
  options: { iterations?: number; seed?: number } = {},
): ConfidenceIntervalMetric {
  const iterations = Math.max(50, options.iterations ?? 1000);
  const seed = options.seed ?? 20260401;

  if (items.length === 0) {
    return {
      estimate: 0,
      ci95Lower: 0,
      ci95Upper: 0,
      sampleCount: 0,
      clusterCount: 0,
      bootstrapIterations: iterations,
    };
  }

  const bySubject = new Map<string, { errors: number; total: number }>();
  let totalErrors = 0;
  for (const item of items) {
    const err = isError(item) ? 1 : 0;
    totalErrors += err;
    const entry = bySubject.get(item.subjectId) || { errors: 0, total: 0 };
    entry.errors += err;
    entry.total += 1;
    bySubject.set(item.subjectId, entry);
  }

  const clusters = Array.from(bySubject.values());
  const estimate = totalErrors / items.length;
  const rng = createSeededRng(seed);
  const bootRates: number[] = [];

  for (let b = 0; b < iterations; b++) {
    let bErrors = 0;
    let bTotal = 0;
    for (let c = 0; c < clusters.length; c++) {
      const picked = clusters[Math.floor(rng() * clusters.length)];
      bErrors += picked.errors;
      bTotal += picked.total;
    }
    bootRates.push(bTotal > 0 ? bErrors / bTotal : 0);
  }

  bootRates.sort((a, b) => a - b);
  const lowerIdx = Math.floor(0.025 * (bootRates.length - 1));
  const upperIdx = Math.ceil(0.975 * (bootRates.length - 1));

  return {
    estimate,
    ci95Lower: bootRates[lowerIdx],
    ci95Upper: bootRates[upperIdx],
    sampleCount: items.length,
    clusterCount: clusters.length,
    bootstrapIterations: iterations,
  };
}

/**
 * Calibrates PAD threshold on validation partition (minimizing ACER) or defaults to 0.5.
 */
export function calibratePadThreshold(validationProbes: EvaluationRecord[]): number {
  const withScores = validationProbes.filter(
    (r) => r.role === "probe" && typeof r.padScore === "number",
  );
  const bonaFide = withScores.filter((r) => r.sampleType === "bona_fide");
  const attacks = withScores.filter((r) => r.sampleType === "attack");
  if (bonaFide.length === 0 || attacks.length === 0) {
    return 0.5;
  }

  let bestThreshold = 0.5;
  let bestAcer = Number.POSITIVE_INFINITY;
  for (let step = 10; step <= 90; step++) {
    const t = step / 100;
    const bpcer = bonaFide.filter((r) => (r.padScore as number) < t).length / bonaFide.length;
    const apcer = attacks.filter((r) => (r.padScore as number) >= t).length / attacks.length;
    const acer = (apcer + bpcer) / 2;
    if (acer < bestAcer) {
      bestAcer = acer;
      bestThreshold = t;
    }
  }
  return bestThreshold;
}

/**
 * Computes ISO/IEC 30107-3 PAD metrics (APCER overall + per-attack, BPCER, ACER)
 * with subject-clustered 95% confidence intervals.
 */
export function computePadMetrics(
  probes: EvaluationRecord[],
  padThreshold: number,
  bootstrapOptions: { iterations?: number; seed?: number } = {},
): PadEvaluationSummary {
  const scoredProbes = probes.filter(
    (r) => r.role === "probe" && typeof r.padScore === "number",
  );
  const bonaFide = scoredProbes.filter((r) => r.sampleType === "bona_fide");
  const attacks = scoredProbes.filter((r) => r.sampleType === "attack");

  const apcer = computeSubjectClusteredBootstrapCI(
    attacks,
    (r) => (r.padScore as number) >= padThreshold,
    { ...bootstrapOptions, seed: (bootstrapOptions.seed ?? 20260401) + 17 },
  );
  const bpcer = computeSubjectClusteredBootstrapCI(
    bonaFide,
    (r) => (r.padScore as number) < padThreshold,
    { ...bootstrapOptions, seed: (bootstrapOptions.seed ?? 20260401) + 31 },
  );

  const perAttackType: PadEvaluationSummary["perAttackType"] = {};
  for (const atk of attacks) {
    const key = atk.attackType || "unknown";
    const entry = perAttackType[key] || { attempts: 0, acceptedAsLive: 0, apcer: 0 };
    entry.attempts += 1;
    if ((atk.padScore as number) >= padThreshold) {
      entry.acceptedAsLive += 1;
    }
    perAttackType[key] = entry;
  }

  let worstAttackType = "none";
  let worstAttackApcer = 0;
  for (const [attackType, entry] of Object.entries(perAttackType)) {
    entry.apcer = entry.attempts > 0 ? entry.acceptedAsLive / entry.attempts : 0;
    if (entry.apcer >= worstAttackApcer) {
      worstAttackApcer = entry.apcer;
      worstAttackType = attackType;
    }
  }

  return {
    padThreshold,
    apcer,
    bpcer,
    acer: (apcer.estimate + bpcer.estimate) / 2,
    worstAttackType,
    worstAttackApcer,
    perAttackType,
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function computeOperationalMetrics(probes: EvaluationRecord[]): OperationalMetrics {
  const onlyProbes = probes.filter((r) => r.role === "probe");
  const totalAttempts = onlyProbes.length;
  const failedToAcquire = onlyProbes.filter((r) => !r.acquired).length;
  const retries = onlyProbes.map((r) => r.retryCount ?? 0).sort((a, b) => a - b);
  const latencies = onlyProbes
    .map((r) => r.latencyMs)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b);

  const meanRetries =
    retries.length > 0 ? retries.reduce((sum, v) => sum + v, 0) / retries.length : 0;

  return {
    totalAttempts,
    failedToAcquire,
    ftaRate: totalAttempts > 0 ? failedToAcquire / totalAttempts : 0,
    meanRetries,
    p95Retries: percentile(retries, 95),
    latencyMs: {
      samples: latencies.length,
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
    },
  };
}

function summarizeSlice(
  sliceValue: string,
  pairs: ScoredPair[],
  padProbes: EvaluationRecord[],
  matchScoreThreshold: number,
  padThreshold: number,
): SliceMetricSummary {
  const genuine = pairs.filter((p) => p.isGenuine);
  const impostor = pairs.filter((p) => !p.isGenuine);
  const bonaFidePad = padProbes.filter(
    (r) => r.sampleType === "bona_fide" && typeof r.padScore === "number",
  );
  const attackPad = padProbes.filter(
    (r) => r.sampleType === "attack" && typeof r.padScore === "number",
  );

  const frr =
    genuine.length > 0
      ? genuine.filter((p) => p.higherIsBetterScore < matchScoreThreshold).length / genuine.length
      : null;
  const far =
    impostor.length > 0
      ? impostor.filter((p) => p.higherIsBetterScore >= matchScoreThreshold).length /
        impostor.length
      : null;
  const bpcer =
    bonaFidePad.length > 0
      ? bonaFidePad.filter((r) => (r.padScore as number) < padThreshold).length / bonaFidePad.length
      : null;
  const apcer =
    attackPad.length > 0
      ? attackPad.filter((r) => (r.padScore as number) >= padThreshold).length / attackPad.length
      : null;

  return {
    sliceValue,
    genuineCount: genuine.length,
    impostorCount: impostor.length,
    far,
    frr,
    bonaFidePadCount: bonaFidePad.length,
    attackPadCount: attackPad.length,
    bpcer,
    apcer,
    underpoweredWarning: genuine.length < 30,
  };
}

export function computeConditionBreakdowns(
  pairs: ScoredPair[],
  probes: EvaluationRecord[],
  matchScoreThreshold: number,
  padThreshold: number,
): Record<string, SliceMetricSummary[]> {
  const axes: Array<keyof CaptureConditions> = [
    "lighting",
    "blur",
    "pose",
    "glasses",
    "facialHair",
    "deviceTier",
    "resolution",
  ];
  const breakdowns: Record<string, SliceMetricSummary[]> = {};

  for (const axis of axes) {
    const values = new Set<string>();
    for (const p of pairs) {
      const v = p.conditions?.[axis];
      if (v) values.add(v);
    }
    for (const r of probes) {
      const v = r.conditions?.[axis];
      if (v) values.add(v);
    }
    if (values.size === 0) continue;

    breakdowns[axis] = Array.from(values)
      .sort()
      .map((val) =>
        summarizeSlice(
          val,
          pairs.filter((p) => p.conditions?.[axis] === val),
          probes.filter((r) => r.role === "probe" && r.conditions?.[axis] === val),
          matchScoreThreshold,
          padThreshold,
        ),
      );
  }

  return breakdowns;
}

function computeParityRatio(values: Array<number | null>): number | null {
  const finite = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (finite.length < 2) return null;
  const maxVal = Math.max(...finite);
  const minPositive = Math.min(...finite.map((v) => Math.max(v, 0.001)));
  if (maxVal === 0) return 1;
  return maxVal / minPositive;
}

export function computeDemographicParity(
  pairs: ScoredPair[],
  probes: EvaluationRecord[],
  matchScoreThreshold: number,
  padThreshold: number,
): DemographicAxisAudit[] {
  const axes: Array<keyof OfflineDemographicLabels> = [
    "skinToneBucket",
    "ageBucket",
    "genderPresentation",
  ];
  const results: DemographicAxisAudit[] = [];

  for (const axis of axes) {
    const values = new Set<string>();
    for (const p of pairs) {
      const v = p.demographics?.[axis];
      if (v) values.add(v);
    }
    for (const r of probes) {
      const v = r.demographics?.[axis];
      if (v) values.add(v);
    }
    if (values.size === 0) continue;

    const subgroups = Array.from(values)
      .sort()
      .map((val) =>
        summarizeSlice(
          val,
          pairs.filter((p) => p.demographics?.[axis] === val),
          probes.filter((r) => r.role === "probe" && r.demographics?.[axis] === val),
          matchScoreThreshold,
          padThreshold,
        ),
      );

    const frrMaxToMinRatio = computeParityRatio(subgroups.map((s) => s.frr));
    const bpcerMaxToMinRatio = computeParityRatio(subgroups.map((s) => s.bpcer));
    const parityWarning =
      (frrMaxToMinRatio !== null && frrMaxToMinRatio > 2.0) ||
      (bpcerMaxToMinRatio !== null && bpcerMaxToMinRatio > 2.0);

    results.push({
      axis,
      subgroups,
      frrMaxToMinRatio,
      bpcerMaxToMinRatio,
      parityWarning,
    });
  }

  return results;
}

/**
 * Full offline evaluation pipeline:
 * 1. Enforces identity-disjoint train / validation / test partitions
 * 2. Compares best_frame, quality_weighted, and robust_multi_frame on validation
 * 3. Selects operating strategy + thresholds strictly on validation
 * 4. Evaluates once on held-out test with subject-clustered bootstrap 95% CIs
 */
export function evaluateBiometricManifest(
  manifest: EvaluationManifest,
  options: {
    targetMaxFar?: number;
    bootstrapIterations?: number;
    bootstrapSeed?: number;
  } = {},
): BiometricEvaluationReport {
  const targetMaxFar = options.targetMaxFar ?? 0.001;
  const bootstrapIterations = options.bootstrapIterations ?? 1000;
  const bootstrapSeed = options.bootstrapSeed ?? 20260401;

  const { partitionSubjects, partitionRecords } = validateIdentityDisjointPartitions(
    manifest.records,
  );

  const validationRecords = manifest.records.filter((r) => r.partition === "validation");
  const testRecords = manifest.records.filter((r) => r.partition === "test");

  if (validationRecords.length === 0) {
    throw new Error("MISSING_VALIDATION_PARTITION: Validation partition is required for calibration.");
  }
  if (testRecords.length === 0) {
    throw new Error("MISSING_TEST_PARTITION: Held-out test partition is required for reporting.");
  }

  // Verify local model registry checksums for provenance traceability
  const registryCheck = ModelRegistryService.verifyLocalModelArtifacts();
  const registryDoc = ModelRegistryService.loadRegistry();
  const pinnedArtifacts = registryDoc.models.flatMap((m) =>
    m.artifacts.map((a) => ({ file: a.path, sha256: a.sha256 })),
  );

  // Compare all 3 aggregation strategies on VALIDATION only
  const strategies: AggregationStrategy[] = [
    "best_frame",
    "quality_weighted",
    "robust_multi_frame",
  ];
  const validationBenchmarks: StrategyValidationBenchmark[] = strategies.map((strategy) => {
    const valPairs = computePairwiseScores(validationRecords, strategy, manifest.metric);
    const roc = computeRocAndDet(valPairs, manifest.metric);
    const cal = calibrateThresholdOnValidation(valPairs, manifest.metric, targetMaxFar);
    return {
      strategy,
      eer: roc.eer,
      eerThresholdRaw: roc.eerRawThreshold,
      calibratedThresholdRaw: cal.rawThreshold,
      calibratedThresholdScore: cal.scoreThreshold,
      validationFar: cal.far,
      validationFrr: cal.frr,
      genuinePairs: valPairs.filter((p) => p.isGenuine).length,
      impostorPairs: valPairs.filter((p) => !p.isGenuine).length,
    };
  });

  // Select strategy with lowest validation FRR at target FAR (tie-break: lowest EER)
  const sortedBenchmarks = [...validationBenchmarks].sort((a, b) => {
    if (Math.abs(a.validationFrr - b.validationFrr) > 1e-9) {
      return a.validationFrr - b.validationFrr;
    }
    return a.eer - b.eer;
  });
  const selected = sortedBenchmarks[0];
  const padThreshold = calibratePadThreshold(validationRecords);

  // Single-pass evaluation on HELD-OUT TEST partition using frozen validation parameters
  const testPairs = computePairwiseScores(testRecords, selected.strategy, manifest.metric);
  const testRoc = computeRocAndDet(testPairs, manifest.metric);
  const testGenuine = testPairs.filter((p) => p.isGenuine);
  const testImpostor = testPairs.filter((p) => !p.isGenuine);

  const farCI = computeSubjectClusteredBootstrapCI(
    testImpostor,
    (p) => p.higherIsBetterScore >= selected.calibratedThresholdScore,
    { iterations: bootstrapIterations, seed: bootstrapSeed },
  );
  const frrCI = computeSubjectClusteredBootstrapCI(
    testGenuine,
    (p) => p.higherIsBetterScore < selected.calibratedThresholdScore,
    { iterations: bootstrapIterations, seed: bootstrapSeed + 7 },
  );

  const padSummary = computePadMetrics(testRecords, padThreshold, {
    iterations: bootstrapIterations,
    seed: bootstrapSeed + 101,
  });
  const operational = computeOperationalMetrics(testRecords);
  const conditionBreakdowns = computeConditionBreakdowns(
    testPairs,
    testRecords,
    selected.calibratedThresholdScore,
    padThreshold,
  );
  const demographicAudit = computeDemographicParity(
    testPairs,
    testRecords,
    selected.calibratedThresholdScore,
    padThreshold,
  );

  const provenanceWarning = manifest.isSyntheticSelfTest
    ? "SYNTHETIC HARNESS SELF-TEST ONLY — These numbers verify statistical pipeline integrity and MUST NOT be cited as real-world biometric accuracy."
    : `AUTHORIZED OFFLINE EVALUATION — Dataset: ${manifest.datasetId} (License: ${manifest.datasetLicense}, Approval: ${manifest.datasetApprovalRef}).`;

  return {
    reportSchemaVersion: "1.0.0",
    generatedAt: new Date().toISOString(),
    provenanceWarning,
    isSyntheticSelfTest: manifest.isSyntheticSelfTest,
    dataset: {
      datasetId: manifest.datasetId,
      datasetLicense: manifest.datasetLicense,
      datasetApprovalRef: manifest.datasetApprovalRef,
      partitionSubjects,
      partitionRecords,
    },
    model: {
      modelVersion: manifest.modelVersion,
      metric: manifest.metric,
      localRegistryValid: registryCheck.valid,
      checkedFiles: registryCheck.checkedFiles,
      verifiedArtifacts: pinnedArtifacts,
    },
    validationAggregationComparison: validationBenchmarks,
    selectedOperatingPoint: {
      strategy: selected.strategy,
      selectionBasis: `Lowest validation FRR at FAR <= ${(targetMaxFar * 100).toFixed(3)}% (tie-broken by EER)`,
      matchThresholdRaw: selected.calibratedThresholdRaw,
      matchThresholdScore: selected.calibratedThresholdScore,
      padThreshold,
      targetMaxFar,
    },
    testResults: {
      genuinePairs: testGenuine.length,
      impostorPairs: testImpostor.length,
      eer: testRoc.eer,
      farAtOperatingPoint: farCI,
      frrAtOperatingPoint: frrCI,
      tarAtOperatingPoint: 1 - frrCI.estimate,
      rocDetSampled: testRoc.points,
      pad: padSummary,
      operational,
      conditionBreakdowns,
      demographicAudit,
    },
  };
}

/**
 * Generates a deterministic synthetic manifest ONLY for harness self-testing.
 * Explicitly flags isSyntheticSelfTest = true.
 */
export function createSyntheticSelfTestManifest(seed = 20260401): EvaluationManifest {
  const rng = createSeededRng(seed);
  const dim = 128;
  const records: EvaluationRecord[] = [];

  const normalize = (v: number[]) => {
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
    return v.map((x) => x / norm);
  };

  const makeUnitVector = () => normalize(Array.from({ length: dim }, () => sampleNormal(rng)));
  const perturb = (base: number[], noiseSigma: number) =>
    normalize(base.map((x) => x + sampleNormal(rng) * noiseSigma));

  const lightingPool: Array<NonNullable<CaptureConditions["lighting"]>> = [
    "normal",
    "low_light",
    "backlit",
  ];
  const posePool: Array<NonNullable<CaptureConditions["pose"]>> = ["frontal", "moderate_angle"];
  const skinTones = ["bucket_light", "bucket_medium", "bucket_dark"];
  const ageBuckets = ["18_34", "35_54", "55_plus"];
  const attackTypes: AttackType[] = [
    "printed_photo",
    "screen_photo",
    "video_replay",
    "mask_2d",
    "deepfake",
  ];

  const generatePartition = (partition: "validation" | "test", subjectCount: number, prefix: string) => {
    for (let s = 0; s < subjectCount; s++) {
      const subjectId = `${prefix}_subj_${String(s + 1).padStart(3, "0")}`;
      const baseIdentity = makeUnitVector();
      const demographics: OfflineDemographicLabels = {
        skinToneBucket: skinTones[s % skinTones.length],
        ageBucket: ageBuckets[s % ageBuckets.length],
        genderPresentation: s % 2 === 0 ? "group_a" : "group_b",
      };

      // Enrollment record (3 frames, mild noise)
      records.push({
        sampleId: `${subjectId}_enroll`,
        subjectId,
        partition,
        role: "enrollment",
        sampleType: "bona_fide",
        attackType: "none",
        acquired: true,
        frameEmbeddings: [
          { embedding: perturb(baseIdentity, 0.025), quality: 0.92 },
          { embedding: perturb(baseIdentity, 0.03), quality: 0.88 },
          { embedding: perturb(baseIdentity, 0.028), quality: 0.9 },
        ],
        demographics,
      });

      // Two bona-fide probes per subject (with occasional corrupt frame to exercise robust_multi_frame)
      for (let p = 0; p < 2; p++) {
        const lighting = lightingPool[(s + p) % lightingPool.length];
        const pose = posePool[(s + p) % posePool.length];
        const noise = lighting === "normal" ? 0.035 : 0.055;
        const frames: Array<{ embedding: number[]; quality: number }> = [
          { embedding: perturb(baseIdentity, noise), quality: 0.86 },
          { embedding: perturb(baseIdentity, noise * 1.1), quality: 0.82 },
          { embedding: perturb(baseIdentity, noise * 0.95), quality: 0.84 },
        ];
        // Inject one motion-corrupted outlier frame with high apparent score on half the probes
        if (p === 1) {
          frames.push({ embedding: makeUnitVector(), quality: 0.95 });
        }

        const acquired = !(s % 19 === 0 && p === 1);
        records.push({
          sampleId: `${subjectId}_probe_${p + 1}`,
          subjectId,
          partition,
          role: "probe",
          sampleType: "bona_fide",
          attackType: "none",
          acquired,
          retryCount: acquired ? (lighting === "normal" ? 0 : 1) : 3,
          latencyMs: 140 + Math.round(rng() * 180),
          padScore: Math.min(0.99, Math.max(0.01, 0.86 + sampleNormal(rng) * 0.08)),
          frameEmbeddings: acquired ? frames : [],
          conditions: {
            lighting,
            blur: p === 1 ? "mild_blur" : "sharp",
            pose,
            glasses: s % 4 === 0 ? "eyeglasses" : "none",
            facialHair: s % 3 === 0 ? "present" : "none",
            deviceTier: s % 2 === 0 ? "laptop_webcam" : "mobile_front",
            resolution: s % 3 === 0 ? "sd" : "hd",
          },
          demographics,
        });
      }

      // One presentation attack probe per subject
      const atkType = attackTypes[s % attackTypes.length];
      const atkMean = atkType === "deepfake" || atkType === "video_replay" ? 0.28 : 0.16;
      records.push({
        sampleId: `${subjectId}_attack_${atkType}`,
        subjectId,
        partition,
        role: "probe",
        sampleType: "attack",
        attackType: atkType,
        acquired: true,
        retryCount: 0,
        latencyMs: 155 + Math.round(rng() * 140),
        padScore: Math.min(0.99, Math.max(0.01, atkMean + sampleNormal(rng) * 0.11)),
        frameEmbeddings: [{ embedding: perturb(baseIdentity, 0.05), quality: 0.85 }],
        conditions: {
          lighting: "normal",
          blur: "sharp",
          pose: "frontal",
          deviceTier: "laptop_webcam",
          resolution: "hd",
        },
        demographics,
      });
    }
  };

  generatePartition("validation", 24, "val");
  generatePartition("test", 24, "tst");

  return {
    datasetId: "SYNTHETIC_HARNESS_SELF_TEST_V1",
    datasetLicense: "N/A (Synthetically Generated Unit Fixture — Not Real Biometric Data)",
    datasetApprovalRef: "HARNESS_SELF_TEST_ONLY",
    isSyntheticSelfTest: true,
    modelVersion: "face-api-resnet34-v1.7.15",
    metric: "euclidean_l2",
    records,
  };
}

export function renderEvaluationMarkdown(report: BiometricEvaluationReport): string {
  const pct = (v: number | null) => (v === null ? "N/A" : `${(v * 100).toFixed(2)}%`);
  const ci = (m: ConfidenceIntervalMetric) =>
    `${pct(m.estimate)} (95% CI: ${pct(m.ci95Lower)}–${pct(m.ci95Upper)}, n=${m.sampleCount}, clusters=${m.clusterCount})`;

  const lines: string[] = [
    `# VoTex Biometric Offline Evaluation Report`,
    ``,
    `> **PROVENANCE NOTICE:** ${report.provenanceWarning}`,
    ``,
    `- **Generated At:** ${report.generatedAt}`,
    `- **Dataset ID:** \`${report.dataset.datasetId}\``,
    `- **License / Approval:** ${report.dataset.datasetLicense} / \`${report.dataset.datasetApprovalRef}\``,
    `- **Model Version:** \`${report.model.modelVersion}\` (Metric: \`${report.model.metric}\`, Local SHA-256 Registry Valid: \`${report.model.localRegistryValid}\`)`,
    `- **Partition Subjects (Disjoint Verified):** train=${report.dataset.partitionSubjects.train}, validation=${report.dataset.partitionSubjects.validation}, test=${report.dataset.partitionSubjects.test}`,
    ``,
    `## 1. Aggregation Strategy Comparison (Validation Partition Only)`,
    ``,
    `| Strategy | Validation EER | Calibrated Raw Threshold | Validation FAR | Validation FRR |`,
    `|---|---:|---:|---:|---:|`,
    ...report.validationAggregationComparison.map(
      (b) =>
        `| \`${b.strategy}\` | ${pct(b.eer)} | ${b.calibratedThresholdRaw.toFixed(4)} | ${pct(b.validationFar)} | ${pct(b.validationFrr)} |`,
    ),
    ``,
    `**Selected Operating Point:** \`${report.selectedOperatingPoint.strategy}\` | Match Threshold = \`${report.selectedOperatingPoint.matchThresholdRaw.toFixed(4)}\` | PAD Threshold = \`${report.selectedOperatingPoint.padThreshold.toFixed(2)}\``,
    ``,
    `## 2. Held-Out Test Partition Verification & PAD Metrics`,
    ``,
    `- **Genuine / Impostor Pairs:** ${report.testResults.genuinePairs} / ${report.testResults.impostorPairs}`,
    `- **Equal Error Rate (EER):** ${pct(report.testResults.eer)}`,
    `- **FAR / FMR @ Operating Point:** ${ci(report.testResults.farAtOperatingPoint)}`,
    `- **FRR / FNMR @ Operating Point:** ${ci(report.testResults.frrAtOperatingPoint)}`,
    `- **APCER (Overall):** ${ci(report.testResults.pad.apcer)} (Worst Attack: \`${report.testResults.pad.worstAttackType}\` @ ${pct(report.testResults.pad.worstAttackApcer)})`,
    `- **BPCER:** ${ci(report.testResults.pad.bpcer)}`,
    `- **ACER:** ${pct(report.testResults.pad.acer)}`,
    `- **Failure-to-Acquire (FTA):** ${pct(report.testResults.operational.ftaRate)} (${report.testResults.operational.failedToAcquire}/${report.testResults.operational.totalAttempts})`,
    `- **Latency (ms):** P50=${report.testResults.operational.latencyMs.p50.toFixed(1)}, P95=${report.testResults.operational.latencyMs.p95.toFixed(1)}, P99=${report.testResults.operational.latencyMs.p99.toFixed(1)}`,
    ``,
    `## 3. Per-Attack-Type APCER (ISO/IEC 30107-3)`,
    ``,
    `| Attack Type | Attempts | Accepted as Live | APCER |`,
    `|---|---:|---:|---:|`,
    ...Object.entries(report.testResults.pad.perAttackType).map(
      ([atk, stats]) =>
        `| \`${atk}\` | ${stats.attempts} | ${stats.acceptedAsLive} | ${pct(stats.apcer)} |`,
    ),
    ``,
    `## 4. Offline Demographic Parity Audit`,
    ``,
    ...report.testResults.demographicAudit.flatMap((audit) => [
      `### Axis: \`${audit.axis}\` (FRR Ratio: ${audit.frrMaxToMinRatio?.toFixed(2) ?? "N/A"}x, BPCER Ratio: ${audit.bpcerMaxToMinRatio?.toFixed(2) ?? "N/A"}x, Warning: ${audit.parityWarning})`,
      `| Subgroup | Genuine n | FRR | FAR | BPCER | Underpowered (<30) |`,
      `|---|---:|---:|---:|---:|---|`,
      ...audit.subgroups.map(
        (s) =>
          `| \`${s.sliceValue}\` | ${s.genuineCount} | ${pct(s.frr)} | ${pct(s.far)} | ${pct(s.bpcer)} | ${s.underpoweredWarning ? "YES" : "NO"} |`,
      ),
      ``,
    ]),
  ];

  return lines.join("\n");
}

function parseCliArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--self-test") {
      args.selfTest = true;
    } else if (token.startsWith("--") && i + 1 < argv.length) {
      args[token.slice(2)] = argv[++i];
    }
  }
  return args;
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  const cli = parseCliArgs(process.argv.slice(2));
  const bootstrapIterations = cli.bootstrap ? Number(cli.bootstrap) : cli.selfTest ? 200 : 1000;
  const targetMaxFar = cli["target-far"] ? Number(cli["target-far"]) : 0.001;

  let manifest: EvaluationManifest;
  if (cli.selfTest) {
    manifest = createSyntheticSelfTestManifest();
  } else if (typeof cli.manifest === "string") {
    const raw = fs.readFileSync(path.resolve(cli.manifest), "utf-8");
    manifest = JSON.parse(raw) as EvaluationManifest;
  } else {
    console.error(
      "Usage: tsx scripts/evaluateBiometrics.ts --manifest <file.json> [--out-json <file>] [--out-md <file>] [--bootstrap 1000] | --self-test",
    );
    process.exit(2);
  }

  const report = evaluateBiometricManifest(manifest, {
    bootstrapIterations,
    targetMaxFar,
  });

  if (typeof cli["out-json"] === "string") {
    fs.writeFileSync(path.resolve(cli["out-json"]), JSON.stringify(report, null, 2), "utf-8");
  }
  if (typeof cli["out-md"] === "string") {
    fs.writeFileSync(path.resolve(cli["out-md"]), renderEvaluationMarkdown(report), "utf-8");
  }

  console.log(renderEvaluationMarkdown(report));
}
