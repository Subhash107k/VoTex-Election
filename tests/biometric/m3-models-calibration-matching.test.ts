import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, afterEach } from "vitest";
import { ModelRegistryService } from "../../services/modelRegistry.service.js";
import {
  aggregateEmbeddings,
  compareEmbeddings,
  validateEmbeddingVector,
} from "../../services/embeddingAggregator.js";
import { BiometricVaultService } from "../../services/biometricVault.service.js";
import { FaceVerificationService } from "../../services/faceVerification.service.js";
import { Database, User } from "../../src/db/dbService.js";

/**
 * Milestone M3 Synthetic Software Verification Suite
 * Tests SHA-256 model integrity verification, uncalibrated hypothesis metadata,
 * 3-strategy multi-frame aggregation, realistic genuine/impostor separation,
 * and model-version mismatch fail-closed rejection.
 * (Synthetic software tests — NOT real biometric accuracy evaluation.)
 */
describe("M3 — Model Registry SHA-256, Calibration Config & Embedding Aggregation", () => {
  afterEach(() => {
    ModelRegistryService.clearCache();
    delete process.env.BIOMETRIC_ACTIVE_MODEL_VERSION;
  });

  it("verifies exact SHA-256 checksums for all pinned bundled model artifacts in public/models/", () => {
    const report = ModelRegistryService.verifyLocalModelArtifacts();
    expect(report.valid).toBe(true);
    expect(report.checkedFiles).toBe(10);
    expect(report.failures).toHaveLength(0);
  });

  it("fails closed when a pinned model weight file is tampered with by 1 byte", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "votex-model-test-"));
    try {
      const dummyRel = "models/test-shard.bin";
      const absDummy = path.join(tmpDir, dummyRel);
      fs.mkdirSync(path.dirname(absDummy), { recursive: true });
      fs.writeFileSync(absDummy, Buffer.from("original-weights-bytes"));

      const report = ModelRegistryService.verifyLocalModelArtifacts(tmpDir, {
        schemaVersion: "1.0.0",
        updatedAt: "2026-11-29",
        models: [
          {
            modelId: "test-model",
            modelVersion: "test-model-v1",
            role: "test",
            authoritativeForHighAssurance: false,
            codeLicense: "MIT",
            weightsLicense: "MIT",
            trainingDataProvenance: "synthetic-unit-test",
            artifacts: [
              {
                path: dummyRel,
                bytes: Buffer.from("original-weights-bytes").length,
                sha256: "0".repeat(64), // intentionally wrong digest
              },
            ],
          },
        ],
      });

      expect(report.valid).toBe(false);
      expect(report.failures).toHaveLength(1);
      expect(report.failures[0].reason).toMatch(/SHA-256 mismatch/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("marks all initial thresholds explicitly as uncalibrated_hypothesis", () => {
    const cal = ModelRegistryService.loadCalibration();
    expect(cal.calibrationStatus).toBe("uncalibrated_hypothesis");
    expect(cal.datasetId).toBeNull();
    const spec = ModelRegistryService.getMatchThresholdForLevel("HIGH", "euclidean_l2");
    expect(spec.calibrationStatus).toBe("uncalibrated_hypothesis");
    expect(spec.threshold).toBeLessThan(
      ModelRegistryService.getMatchThresholdForLevel("LOW", "euclidean_l2").threshold,
    );
  });

  it("evaluates best_frame, quality_weighted, and robust_multi_frame (rejecting outlier frames)", () => {
    const base = Array.from({ length: 128 }, (_, i) => Math.sin(i + 1) * 0.15);
    const frameGood1 = base.map((v, i) => v + (i % 3 === 0 ? 0.005 : -0.003));
    const frameGood2 = base.map((v, i) => v + (i % 5 === 0 ? -0.004 : 0.002));
    const frameGood3 = base.map((v, i) => v + (i % 2 === 0 ? 0.003 : -0.002));
    const frameCorruptedOutlier = base.map((v) => -v * 3.0);

    const samples = [
      { vector: frameGood1, qualityScore: 84 },
      { vector: frameGood2, qualityScore: 93 },
      { vector: frameGood3, qualityScore: 87 },
      { vector: frameCorruptedOutlier, qualityScore: 80 },
    ];

    const bestRes = aggregateEmbeddings(samples, {
      strategy: "best_frame",
      metric: "euclidean_l2",
      normalizeBeforeCompare: false,
    });
    expect(bestRes.usedCount).toBe(1);
    expect(bestRes.vector).toEqual(frameGood2);

    const weightedRes = aggregateEmbeddings(samples, {
      strategy: "quality_weighted",
      metric: "euclidean_l2",
      normalizeBeforeCompare: false,
    });
    expect(weightedRes.usedCount).toBe(4);

    const robustRes = aggregateEmbeddings(samples, {
      strategy: "robust_multi_frame",
      metric: "euclidean_l2",
      normalizeBeforeCompare: false,
    });
    expect(robustRes.rejectedOutliers).toBeGreaterThanOrEqual(1);

    // Robust aggregation stays far closer to the genuine cluster than un-trimmed weighted averaging
    const distWeighted = compareEmbeddings(weightedRes.vector, base, {
      metric: "euclidean_l2",
      threshold: 0.5,
      normalizeBeforeCompare: false,
    }).rawScore;
    const distRobust = compareEmbeddings(robustRes.vector, base, {
      metric: "euclidean_l2",
      threshold: 0.5,
      normalizeBeforeCompare: false,
    }).rawScore;
    expect(distRobust).toBeLessThan(distWeighted);
    expect(distRobust).toBeLessThan(0.05);
  });

  it("separates realistic genuine vs impostor embeddings and rejects degenerate vectors without exact-equality false positives", () => {
    const enrolled = Array.from({ length: 128 }, (_, i) => Math.cos(i * 0.7) * 0.14);
    const genuineProbe = enrolled.map((v, i) => v + Math.sin(i) * 0.015);
    const impostorProbe = Array.from({ length: 128 }, (_, i) => Math.sin(i * 1.9 + 2) * 0.14);

    // Degenerate / invalid vectors rejected
    expect(validateEmbeddingVector(new Array(128).fill(0), 128)).toBeNull();
    expect(validateEmbeddingVector(new Array(128).fill(0.5), 128)).toBeNull();
    expect(validateEmbeddingVector([1, 2, 3], 128)).toBeNull();
    expect(validateEmbeddingVector([NaN, ...enrolled.slice(1)], 128)).toBeNull();

    // Euclidean metric
    const genEuc = compareEmbeddings(genuineProbe, enrolled, {
      metric: "euclidean_l2",
      threshold: 0.5,
      normalizeBeforeCompare: false,
    });
    const impEuc = compareEmbeddings(impostorProbe, enrolled, {
      metric: "euclidean_l2",
      threshold: 0.5,
      normalizeBeforeCompare: false,
    });
    expect(genEuc.matched).toBe(true);
    expect(impEuc.matched).toBe(false);

    // Cosine metric
    const genCos = compareEmbeddings(genuineProbe, enrolled, {
      metric: "cosine",
      threshold: 0.6,
      normalizeBeforeCompare: true,
    });
    const impCos = compareEmbeddings(impostorProbe, enrolled, {
      metric: "cosine",
      threshold: 0.6,
      normalizeBeforeCompare: true,
    });
    expect(genCos.matched).toBe(true);
    expect(impCos.matched).toBe(false);

    // Correction #1 & #11: identical vectors are NOT spuriously rejected by compareEmbeddings
    const identicalCheck = compareEmbeddings(enrolled, enrolled, {
      metric: "euclidean_l2",
      threshold: 0.5,
      normalizeBeforeCompare: false,
    });
    expect(identicalCheck.matched).toBe(true);
  });

  it("fails closed with MODEL_VERSION_MISMATCH_REENROLL_REQUIRED when enrolled modelVersion differs from active modelVersion", async () => {
    const vec = Array.from({ length: 128 }, (_, i) => Math.cos(i * 0.5) * 0.12);
    const user: User = {
      id: "usr_m3_model_mismatch",
      fullName: "Model Version Voter",
      username: "m3voter",
      nationalID: "M3NID001",
      email: "m3voter@test.votex.gov",
      mobile: "+9779805555551",
      passwordHash: "hash",
      role: "Voter",
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      isProfileComplete: true,
      createdAt: new Date().toISOString(),
    };
    await Database.createUser(user);
    await BiometricVaultService.storeEnrolledTemplate({
      userId: user.id,
      vector: vec,
      modelId: "legacy-model",
      modelVersion: "legacy-model-v0",
      metric: "euclidean_l2",
    });

    const started = await FaceVerificationService.start(user, "elec_m3_test", {
      ipAddress: "127.0.0.1",
      userAgent: "vitest",
    });

    const decision = await FaceVerificationService.match(
      user,
      {
        verificationId: started.verificationId,
        electionId: "elec_m3_test",
        capturedImage: `data:image/jpeg;base64,${"A".repeat(160)}`,
        faceTemplate: vec,
        matchThreshold: 0.5,
        checkLiveness: true,
        livenessChecks: {
          blinkDetected: true,
          headTurnLeft: true,
          headTurnRight: true,
          returnedToCenter: true,
          faceDetected: true,
          leftEye: true,
          rightEye: true,
          nose: true,
          mouth: true,
          faceCentered: true,
          imageQualityGood: true,
          lightingGood: true,
          distanceGood: true,
          stable: true,
        },
        quality: {
          brightness: 70,
          sharpness: 80,
          qualityScore: 85,
          livenessScore: 90,
          confidenceScore: 0.95,
        },
      },
      { ipAddress: "127.0.0.1", userAgent: "vitest" },
    );

    expect(decision.verificationResult).toBe("Failed");
    expect(decision.errorCode).toBe("MODEL_VERSION_MISMATCH_REENROLL_REQUIRED");
  });
});
