import { describe, it, expect } from "vitest";
import {
  calibrateThresholdOnValidation,
  computeDemographicParity,
  computePadMetrics,
  computePairwiseScores,
  computeRocAndDet,
  computeSubjectClusteredBootstrapCI,
  createSyntheticSelfTestManifest,
  evaluateBiometricManifest,
  renderEvaluationMarkdown,
  validateIdentityDisjointPartitions,
  type EvaluationRecord,
  type ScoredPair,
} from "../../scripts/evaluateBiometrics.js";

describe("M7 — Offline Ethical Biometric Evaluation & Calibration Harness", () => {
  it("rejects manifests with subject identity overlap across train / validation / test partitions", () => {
    const vec = Array.from({ length: 128 }, (_, i) => (i === 0 ? 1 : 0));
    const leakyRecords: EvaluationRecord[] = [
      {
        sampleId: "s1_val",
        subjectId: "subj_overlap_001",
        partition: "validation",
        role: "enrollment",
        sampleType: "bona_fide",
        attackType: "none",
        acquired: true,
        frameEmbeddings: [{ embedding: vec, quality: 0.9 }],
      },
      {
        sampleId: "s1_test",
        subjectId: "subj_overlap_001",
        partition: "test",
        role: "probe",
        sampleType: "bona_fide",
        attackType: "none",
        acquired: true,
        frameEmbeddings: [{ embedding: vec, quality: 0.9 }],
      },
    ];

    expect(() => validateIdentityDisjointPartitions(leakyRecords)).toThrow(
      /PARTITION_IDENTITY_LEAKAGE/,
    );
  });

  it("computes exact ROC/DET/EER and subject-clustered bootstrap 95% CIs deterministically", () => {
    const pairs: ScoredPair[] = [
      // 4 genuine subjects (all high scores except 1 false reject at threshold -0.45)
      { subjectId: "g1", isGenuine: true, higherIsBetterScore: -0.15, rawMetricValue: 0.15 },
      { subjectId: "g2", isGenuine: true, higherIsBetterScore: -0.2, rawMetricValue: 0.2 },
      { subjectId: "g3", isGenuine: true, higherIsBetterScore: -0.25, rawMetricValue: 0.25 },
      { subjectId: "g4", isGenuine: true, higherIsBetterScore: -0.55, rawMetricValue: 0.55 },
      // 4 impostor subjects (all low scores except 1 false accept)
      { subjectId: "i1", isGenuine: false, higherIsBetterScore: -0.85, rawMetricValue: 0.85 },
      { subjectId: "i2", isGenuine: false, higherIsBetterScore: -0.78, rawMetricValue: 0.78 },
      { subjectId: "i3", isGenuine: false, higherIsBetterScore: -0.72, rawMetricValue: 0.72 },
      { subjectId: "i4", isGenuine: false, higherIsBetterScore: -0.4, rawMetricValue: 0.4 },
    ];

    const roc = computeRocAndDet(pairs, "euclidean_l2");
    expect(roc.eer).toBeGreaterThanOrEqual(0);
    expect(roc.eer).toBeLessThanOrEqual(0.35);
    expect(roc.points.length).toBeGreaterThan(0);

    const cal = calibrateThresholdOnValidation(pairs, "euclidean_l2", 0.05);
    expect(cal.far).toBeLessThanOrEqual(0.05);

    // Determinism of seeded subject-clustered bootstrap
    const ciA = computeSubjectClusteredBootstrapCI(
      pairs.filter((p) => p.isGenuine),
      (p) => p.higherIsBetterScore < -0.45,
      { iterations: 300, seed: 12345 },
    );
    const ciB = computeSubjectClusteredBootstrapCI(
      pairs.filter((p) => p.isGenuine),
      (p) => p.higherIsBetterScore < -0.45,
      { iterations: 300, seed: 12345 },
    );

    expect(ciA).toEqual(ciB);
    expect(ciA.estimate).toBeCloseTo(0.25, 5);
    expect(ciA.ci95Lower).toBeLessThanOrEqual(ciA.estimate);
    expect(ciA.ci95Upper).toBeGreaterThanOrEqual(ciA.estimate);
    expect(ciA.clusterCount).toBe(4);
  });

  it("benchmarks best_frame, quality_weighted, and robust_multi_frame and detects outlier resilience", () => {
    const manifest = createSyntheticSelfTestManifest(20260401);
    const valRecords = manifest.records.filter((r) => r.partition === "validation");

    const bestPairs = computePairwiseScores(valRecords, "best_frame", "euclidean_l2");
    const robustPairs = computePairwiseScores(valRecords, "robust_multi_frame", "euclidean_l2");

    const bestRoc = computeRocAndDet(bestPairs, "euclidean_l2");
    const robustRoc = computeRocAndDet(robustPairs, "euclidean_l2");

    // Synthetic self-test injects a corrupt high-quality-labeled outlier frame in half the probes;
    // robust_multi_frame MUST outperform naive best_frame on validation EER.
    expect(robustRoc.eer).toBeLessThan(bestRoc.eer);
  });

  it("computes ISO/IEC 30107-3 APCER/BPCER/ACER per attack species and flags >2x demographic disparity", () => {
    const dummyVec = Array.from({ length: 128 }, (_, i) => (i === 0 ? 1 : 0));
    const probes: EvaluationRecord[] = [
      // Bona fide probes across two subgroups (group_x has 0% BPCER, group_y has 50% BPCER -> parity warning)
      {
        sampleId: "bf1",
        subjectId: "s1",
        partition: "test",
        role: "probe",
        sampleType: "bona_fide",
        attackType: "none",
        acquired: true,
        padScore: 0.9,
        frameEmbeddings: [{ embedding: dummyVec, quality: 0.9 }],
        demographics: { skinToneBucket: "group_x" },
      },
      {
        sampleId: "bf2",
        subjectId: "s2",
        partition: "test",
        role: "probe",
        sampleType: "bona_fide",
        attackType: "none",
        acquired: true,
        padScore: 0.85,
        frameEmbeddings: [{ embedding: dummyVec, quality: 0.9 }],
        demographics: { skinToneBucket: "group_x" },
      },
      {
        sampleId: "bf3",
        subjectId: "s3",
        partition: "test",
        role: "probe",
        sampleType: "bona_fide",
        attackType: "none",
        acquired: true,
        padScore: 0.2,
        frameEmbeddings: [{ embedding: dummyVec, quality: 0.9 }],
        demographics: { skinToneBucket: "group_y" },
      },
      {
        sampleId: "bf4",
        subjectId: "s4",
        partition: "test",
        role: "probe",
        sampleType: "bona_fide",
        attackType: "none",
        acquired: true,
        padScore: 0.8,
        frameEmbeddings: [{ embedding: dummyVec, quality: 0.9 }],
        demographics: { skinToneBucket: "group_y" },
      },
      // Attacks: 0/1 printed_photo accepted, 1/1 deepfake accepted
      {
        sampleId: "atk1",
        subjectId: "s5",
        partition: "test",
        role: "probe",
        sampleType: "attack",
        attackType: "printed_photo",
        acquired: true,
        padScore: 0.1,
        frameEmbeddings: [{ embedding: dummyVec, quality: 0.9 }],
      },
      {
        sampleId: "atk2",
        subjectId: "s6",
        partition: "test",
        role: "probe",
        sampleType: "attack",
        attackType: "deepfake",
        acquired: true,
        padScore: 0.75,
        frameEmbeddings: [{ embedding: dummyVec, quality: 0.9 }],
      },
    ];

    const pad = computePadMetrics(probes, 0.5, { iterations: 100, seed: 42 });
    expect(pad.apcer.estimate).toBeCloseTo(0.5, 5);
    expect(pad.bpcer.estimate).toBeCloseTo(0.25, 5);
    expect(pad.acer).toBeCloseTo(0.375, 5);
    expect(pad.worstAttackType).toBe("deepfake");
    expect(pad.worstAttackApcer).toBeCloseTo(1.0, 5);
    expect(pad.perAttackType.printed_photo.apcer).toBe(0);

    const demo = computeDemographicParity([], probes, -0.5, 0.5);
    const skinAxis = demo.find((d) => d.axis === "skinToneBucket");
    expect(skinAxis).toBeDefined();
    expect(skinAxis!.parityWarning).toBe(true);
    expect(skinAxis!.subgroups.every((s) => s.underpoweredWarning)).toBe(true);
  });

  it("executes full end-to-end synthetic self-test with explicit non-production provenance warning", () => {
    const manifest = createSyntheticSelfTestManifest(20260401);
    const report = evaluateBiometricManifest(manifest, {
      bootstrapIterations: 120,
      targetMaxFar: 0.01,
    });

    expect(report.isSyntheticSelfTest).toBe(true);
    expect(report.provenanceWarning).toMatch(/SYNTHETIC HARNESS SELF-TEST ONLY/);
    expect(report.model.localRegistryValid).toBe(true);
    expect(report.model.verifiedArtifacts.length).toBe(10);
    expect(report.validationAggregationComparison.map((b) => b.strategy)).toEqual([
      "best_frame",
      "quality_weighted",
      "robust_multi_frame",
    ]);
    const minValFrr = Math.min(
      ...report.validationAggregationComparison.map((b) => b.validationFrr),
    );
    const chosenBenchmark = report.validationAggregationComparison.find(
      (b) => b.strategy === report.selectedOperatingPoint.strategy,
    );
    expect(chosenBenchmark).toBeDefined();
    expect(chosenBenchmark!.validationFrr).toBeCloseTo(minValFrr, 9);
    // Both multi-frame strategies outperform naive best_frame when corrupt outlier frames exist
    const bestFrameBench = report.validationAggregationComparison.find(
      (b) => b.strategy === "best_frame",
    )!;
    expect(chosenBenchmark!.eer).toBeLessThan(bestFrameBench.eer);
    expect(report.testResults.operational.totalAttempts).toBeGreaterThan(0);
    expect(Object.keys(report.testResults.conditionBreakdowns)).toContain("lighting");
    expect(report.testResults.demographicAudit.length).toBe(3);

    const markdown = renderEvaluationMarkdown(report);
    expect(markdown).toContain("SYNTHETIC HARNESS SELF-TEST ONLY");
    expect(markdown).toContain("Per-Attack-Type APCER");
    expect(markdown).toContain("Offline Demographic Parity Audit");
  });
});
