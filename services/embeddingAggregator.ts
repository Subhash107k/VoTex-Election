import type { SimilarityMetric } from "./biometricVault.service.js";

export type AggregationStrategy =
  | "best_frame"
  | "quality_weighted"
  | "robust_multi_frame";

export interface EmbeddingSample {
  vector: number[];
  qualityScore: number; // Higher is sharper / better aligned (0..100)
  frameIndex?: number;
}

export interface EmbeddingSpec {
  modelVersion: string;
  embeddingDim: number;
  metric: SimilarityMetric;
  normalizeBeforeCompare: boolean;
}

export interface EmbeddingComparisonResult {
  matched: boolean;
  metric: SimilarityMetric;
  rawScore: number; // Euclidean distance (lower is better) or Cosine similarity (higher is better)
  threshold: number;
  normalizedSimilarity: number; // 0..1 display-friendly score strictly derived from rawScore & threshold
}

export function l2Norm(vector: number[]): number {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) {
    sum += vector[i] * vector[i];
  }
  return Math.sqrt(sum);
}

export function normalizeL2(vector: number[]): number[] {
  const norm = l2Norm(vector);
  if (norm <= 1e-12) {
    throw new Error("Cannot L2-normalize a zero-magnitude embedding vector.");
  }
  return vector.map((v) => v / norm);
}

/**
 * Validates structural and numerical integrity of an embedding vector.
 * Does NOT use exact-vector equality as a replay/fraud signal (Correction #1).
 */
export function validateEmbeddingVector(
  raw: unknown,
  expectedDim: number,
): number[] | null {
  if (!Array.isArray(raw) || raw.length !== expectedDim) {
    return null;
  }
  const vec: number[] = new Array(expectedDim);
  let sumSq = 0;
  let minVal = Infinity;
  let maxVal = -Infinity;

  for (let i = 0; i < expectedDim; i++) {
    const val = Number(raw[i]);
    if (!Number.isFinite(val) || Math.abs(val) > 20) {
      return null;
    }
    vec[i] = val;
    sumSq += val * val;
    if (val < minVal) minVal = val;
    if (val > maxVal) maxVal = val;
  }

  const norm = Math.sqrt(sumSq);
  // Reject zero / near-zero vectors and degenerate constant vectors
  if (norm < 1e-4 || maxVal - minVal < 1e-5) {
    return null;
  }
  return vec;
}

export function computeEuclideanDistance(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) {
    throw new Error("Embedding dimensions must match and be non-empty.");
  }
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

export function computeCosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) {
    throw new Error("Embedding dimensions must match and be non-empty.");
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA <= 1e-12 || normB <= 1e-12) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function pairDistance(a: number[], b: number[], metric: SimilarityMetric): number {
  return metric === "cosine"
    ? 1 - computeCosineSimilarity(a, b)
    : computeEuclideanDistance(a, b);
}

function median(values: number[]): number {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

/**
 * Evaluable multi-frame embedding aggregation (Correction #5):
 * Supports best_frame, quality_weighted, and robust_multi_frame (MAD/medoid trimmed mean)
 * so all 3 strategies can be empirically benchmarked on identical validation data.
 */
export function aggregateEmbeddings(
  samples: EmbeddingSample[],
  options: {
    strategy: AggregationStrategy;
    metric: SimilarityMetric;
    normalizeBeforeCompare: boolean;
  },
): {
  vector: number[];
  strategy: AggregationStrategy;
  usedCount: number;
  rejectedOutliers: number;
} {
  if (!samples || samples.length === 0) {
    throw new Error("At least one valid embedding sample is required for aggregation.");
  }

  const dim = samples[0].vector.length;
  for (const s of samples) {
    if (s.vector.length !== dim) {
      throw new Error("Inconsistent embedding dimensions across frames.");
    }
  }

  const maybeNormalize = (v: number[]) =>
    options.normalizeBeforeCompare ? normalizeL2(v) : v;

  if (options.strategy === "best_frame" || samples.length === 1) {
    let best = samples[0];
    for (let i = 1; i < samples.length; i++) {
      if (samples[i].qualityScore > best.qualityScore) {
        best = samples[i];
      }
    }
    return {
      vector: maybeNormalize([...best.vector]),
      strategy: options.strategy,
      usedCount: 1,
      rejectedOutliers: samples.length - 1,
    };
  }

  if (options.strategy === "quality_weighted") {
    const weights = samples.map((s) => Math.max(0.05, s.qualityScore / 100));
    const totalWeight = weights.reduce((acc, w) => acc + w, 0);
    const agg = new Array<number>(dim).fill(0);
    for (let i = 0; i < samples.length; i++) {
      const vec = maybeNormalize(samples[i].vector);
      const w = weights[i] / totalWeight;
      for (let d = 0; d < dim; d++) {
        agg[d] += vec[d] * w;
      }
    }
    return {
      vector: maybeNormalize(agg),
      strategy: "quality_weighted",
      usedCount: samples.length,
      rejectedOutliers: 0,
    };
  }

  // robust_multi_frame: find medoid sample, compute distances to medoid, reject outliers > median + 2*MAD
  const prepared = samples.map((s) => ({
    ...s,
    vec: maybeNormalize(s.vector),
  }));

  if (prepared.length === 2) {
    // With 2 samples, prefer the higher-quality sample rather than risking averaging an outlier
    const best = prepared[0].qualityScore >= prepared[1].qualityScore ? prepared[0] : prepared[1];
    return {
      vector: [...best.vec],
      strategy: "robust_multi_frame",
      usedCount: 1,
      rejectedOutliers: 1,
    };
  }

  let medoidIdx = 0;
  let bestSumDist = Infinity;
  for (let i = 0; i < prepared.length; i++) {
    let sumDist = 0;
    for (let j = 0; j < prepared.length; j++) {
      if (i !== j) sumDist += pairDistance(prepared[i].vec, prepared[j].vec, options.metric);
    }
    if (sumDist < bestSumDist) {
      bestSumDist = sumDist;
      medoidIdx = i;
    }
  }

  const medoidVec = prepared[medoidIdx].vec;
  const dists = prepared.map((p) => pairDistance(p.vec, medoidVec, options.metric));
  const medDist = median(dists);
  const absDevs = dists.map((d) => Math.abs(d - medDist));
  const mad = median(absDevs);
  const cutoff = medDist + Math.max(2.5 * mad, 0.05);

  const inliers = prepared.filter((_, idx) => dists[idx] <= cutoff);
  const kept = inliers.length > 0 ? inliers : [prepared[medoidIdx]];
  const weights = kept.map((s) => Math.max(0.05, s.qualityScore / 100));
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);

  const agg = new Array<number>(dim).fill(0);
  for (let i = 0; i < kept.length; i++) {
    const w = weights[i] / totalWeight;
    for (let d = 0; d < dim; d++) {
      agg[d] += kept[i].vec[d] * w;
    }
  }

  return {
    vector: maybeNormalize(agg),
    strategy: "robust_multi_frame",
    usedCount: kept.length,
    rejectedOutliers: prepared.length - kept.length,
  };
}

export function compareEmbeddings(
  liveVector: number[],
  enrolledVector: number[],
  options: {
    metric: SimilarityMetric;
    threshold: number;
    normalizeBeforeCompare: boolean;
  },
): EmbeddingComparisonResult {
  const live = options.normalizeBeforeCompare ? normalizeL2(liveVector) : liveVector;
  const enrolled = options.normalizeBeforeCompare
    ? normalizeL2(enrolledVector)
    : enrolledVector;

  if (options.metric === "cosine") {
    const cosine = computeCosineSimilarity(live, enrolled);
    const matched = cosine >= options.threshold;
    const normalizedSimilarity = Math.max(0, Math.min(1, Number(((cosine + 1) / 2).toFixed(4))));
    return {
      matched,
      metric: "cosine",
      rawScore: Number(cosine.toFixed(6)),
      threshold: options.threshold,
      normalizedSimilarity,
    };
  }

  const dist = computeEuclideanDistance(live, enrolled);
  const matched = dist <= options.threshold;
  // Map distance 0 -> 1.0, distance == threshold -> 0.60, >= 2.5*threshold -> 0.0
  const scaled = Math.max(0, Math.min(1, 1 - (dist / Math.max(options.threshold, 1e-4)) * 0.4));
  return {
    matched,
    metric: "euclidean_l2",
    rawScore: Number(dist.toFixed(6)),
    threshold: options.threshold,
    normalizedSimilarity: Number(scaled.toFixed(4)),
  };
}
