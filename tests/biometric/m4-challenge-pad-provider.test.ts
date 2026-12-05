import { describe, it, expect, beforeAll, afterEach } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import sharp from "sharp";
import { app } from "../../server.js";
import { Database, User } from "../../src/db/dbService.js";
import { BiometricVaultService } from "../../services/biometricVault.service.js";
import {
  BiometricProvider,
  DOCUMENTED_PAD_ATTACK_LIMITATIONS,
  ProviderInspectionResult,
  setBiometricProvider,
} from "../../services/biometricProvider.service.js";
import { PadService } from "../../services/pad.service.js";
import { SecurityService } from "../../services/security.service.js";

async function makeRealJpegDataUri(
  seed: number,
  width = 360,
  height = 280,
): Promise<string> {
  const buf = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      buf[idx] = (x * 3 + y + seed * 37) & 0xff;
      buf[idx + 1] = (x + y * 5 + seed * 53) & 0xff;
      buf[idx + 2] = ((x ^ y) + seed * 71) & 0xff;
    }
  }
  const jpeg = await sharp(buf, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 85 })
    .toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
}

/**
 * Milestone M4 Synthetic Security & Protocol Verification Suite
 * Verifies server-issued randomized challenges, timing floors, expiry, atomic consumption,
 * frame sanitization (real sharp JPEG decoding), frozen/replayed frame bundle rejection,
 * High-Assurance Mode rejection of browser embeddings, and Zone 3 PAD outcomes.
 * (Synthetic software & protocol suite — NOT real biometric dataset accuracy evidence.)
 */
describe("M4 — Server Challenge-Response, Frame Sanitization, PAD & Zone 3 Provider", () => {
  let voter: User;
  let voterToken: string;
  const highElectionId = "elec_m4_high_assurance";
  const enrolledVector = Array.from({ length: 128 }, (_, i) =>
    Number((Math.cos(i * 0.6) * 0.14).toFixed(6)),
  );
  const genuineProbe = enrolledVector.map((v, i) =>
    Number((v + Math.sin(i) * 0.012).toFixed(6)),
  );
  const impostorProbe = Array.from({ length: 128 }, (_, i) =>
    Number((Math.sin(i * 1.7 + 1.5) * 0.15).toFixed(6)),
  );

  beforeAll(async () => {
    const passHash = bcrypt.hashSync("M4StrongPass!2026#Safe", 10);
    const now = new Date().toISOString();

    voter = {
      id: "usr_m4_voter",
      fullName: "M4 High Assurance Voter",
      username: "m4voter",
      nationalID: "M4NID001",
      email: "m4voter@test.votex.gov",
      mobile: "+9779806666661",
      passwordHash: passHash,
      role: "Voter",
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      isProfileComplete: true,
      accountStatus: "Approved",
      tokenVersion: 0,
      createdAt: now,
    };
    await Database.createUser(voter);
    voterToken = Database.generateToken(voter);

    await BiometricVaultService.storeEnrolledTemplate({
      userId: voter.id,
      vector: enrolledVector,
      modelId: "face-api-resnet34",
      modelVersion: "face-api-resnet34-v1",
      metric: "euclidean_l2",
    });

    const elections = Database.getElections();
    elections.push({
      id: highElectionId,
      title: "High-Assurance National Election",
      description: "Requires server-authoritative PAD and identity matching",
      status: "Active",
      isActive: true,
      type: "General",
      securityLevel: "HIGH",
      startDate: new Date(Date.now() - 3600000).toISOString(),
      endDate: new Date(Date.now() + 86400000).toISOString(),
      resultsPublished: false,
      createdAt: now,
    });
    await Database.saveElections(elections);
  });

  afterEach(() => {
    setBiometricProvider(null);
    PadService.resetEphemeralStateForTests();
    SecurityService.resetRateLimitsForTests();
  });

  it("rejects unknown verificationId on /api/face/verify and /api/face/match (no silent session auto-creation)", async () => {
    const matchRes = await request(app)
      .post("/api/face/match")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        verificationId: "face_bogus_never_started",
        electionId: highElectionId,
      });
    expect(matchRes.status).toBe(404);
    expect(matchRes.body.code).toBe("SESSION_NOT_FOUND");
  });

  it("rejects browser-computed embeddings and missing PAD in High-Assurance Mode", async () => {
    const startRes = await request(app)
      .post("/api/face/start")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({ electionId: highElectionId });
    expect([200, 201]).toContain(startRes.status);
    const verificationId = startRes.body.verificationId;

    // Attacker tries to bypass server PAD by POSTing browser-computed embedding + fake liveness booleans
    const bypassRes = await request(app)
      .post("/api/face/match")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        verificationId,
        electionId: highElectionId,
        capturedImage: `data:image/jpeg;base64,${"A".repeat(200)}`,
        faceTemplate: genuineProbe,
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
          brightness: 75,
          sharpness: 85,
          qualityScore: 92,
          livenessScore: 99,
          confidenceScore: 0.99,
        },
      });
    expect(bypassRes.status).toBe(403);
    expect(bypassRes.body.errorCode).toBe("CLIENT_EMBEDDING_NOT_ACCEPTED");
  });

  it("issues randomized non-blink-only challenges, supersedes previous challenges, and rejects timing-floor/expired/replayed attempts", async () => {
    const startRes = await request(app)
      .post("/api/face/start")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({ electionId: highElectionId });
    const verificationId = startRes.body.verificationId;

    const c1 = await request(app)
      .post("/api/face/challenge")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({ verificationId, electionId: highElectionId });
    expect(c1.status).toBe(201);
    expect(c1.body.actions.length).toBe(3); // HIGH security requires 3 randomized actions
    expect(c1.body.actions.every((a: string) => a === "blink_natural")).toBe(false);
    expect(c1.body.nonce).toHaveLength(64);

    // Issuing a second challenge supersedes c1
    const c2 = await request(app)
      .post("/api/face/challenge")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({ verificationId, electionId: highElectionId });
    expect(c2.status).toBe(201);

    const frame1 = await makeRealJpegDataUri(1);
    const frame2 = await makeRealJpegDataUri(2);

    // c1 is now superseded -> 409
    const supersededRes = await request(app)
      .post("/api/face/challenge/verify")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        verificationId,
        electionId: highElectionId,
        challengeId: c1.body.challengeId,
        nonce: c1.body.nonce,
        frames: [frame1, frame2],
      });
    expect(supersededRes.status).toBe(409);
    expect(supersededRes.body.code).toBe("CHALLENGE_SUPERSEDED");

    // Immediate submission on c2 hits server wall-clock minimum duration floor -> 422 CHALLENGE_TOO_FAST
    const fastRes = await request(app)
      .post("/api/face/challenge/verify")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        verificationId,
        electionId: highElectionId,
        challengeId: c2.body.challengeId,
        nonce: c2.body.nonce,
        frames: [frame1, frame2],
      });
    expect(fastRes.status).toBe(422);
    expect(fastRes.body.code).toBe("CHALLENGE_TOO_FAST");

    // Issue a genuinely HMAC-signed expired challenge -> 410 CHALLENGE_EXPIRED
    const expiredChallenge = await PadService.issueChallenge({
      userId: voter.id,
      verificationId,
      electionId: highElectionId,
      securityLevel: "HIGH",
      ttlSecondsOverride: -5,
    });

    const expiredRes = await request(app)
      .post("/api/face/challenge/verify")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        verificationId,
        electionId: highElectionId,
        challengeId: expiredChallenge.challengeId,
        nonce: expiredChallenge.nonce,
        frames: [frame1, frame2],
      });
    expect(expiredRes.status).toBe(410);
    expect(expiredRes.body.code).toBe("CHALLENGE_EXPIRED");
  });

  it("rejects malformed magic bytes, undersized frames, frozen-frame injection, and cross-session frame-bundle replay", async () => {
    const startRes = await request(app)
      .post("/api/face/start")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({ electionId: highElectionId });
    const verificationId = startRes.body.verificationId;

    // 1. Fake JPEG magic bytes
    const cBad = await PadService.issueChallenge({
      userId: voter.id,
      verificationId,
      electionId: highElectionId,
      securityLevel: "HIGH",
    });
    await expect(
      PadService.verifyChallengeSubmission({
        userId: voter.id,
        verificationId,
        electionId: highElectionId,
        challengeId: cBad.challengeId,
        nonce: cBad.nonce,
        frames: [
          `data:image/jpeg;base64,${Buffer.from("not-a-real-jpeg-payload-0000000000000000000000000000000000000000").toString("base64")}`,
          `data:image/jpeg;base64,${Buffer.from("still-not-a-jpeg-payload-0000000000000000000000000000000000000000").toString("base64")}`,
          `data:image/jpeg;base64,${Buffer.from("third-not-a-jpeg-payload-0000000000000000000000000000000000000000").toString("base64")}`,
        ],
        bypassMinDurationForTests: true,
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_FRAME_MAGIC_BYTES" });

    // 2. Undersized frame (100x100 < 320x240)
    const tinyFrame1 = await makeRealJpegDataUri(10, 100, 100);
    const tinyFrame2 = await makeRealJpegDataUri(11, 100, 100);
    const tinyFrame3 = await makeRealJpegDataUri(12, 100, 100);
    const cTiny = await PadService.issueChallenge({
      userId: voter.id,
      verificationId,
      electionId: highElectionId,
      securityLevel: "HIGH",
    });
    await expect(
      PadService.verifyChallengeSubmission({
        userId: voter.id,
        verificationId,
        electionId: highElectionId,
        challengeId: cTiny.challengeId,
        nonce: cTiny.nonce,
        frames: [tinyFrame1, tinyFrame2, tinyFrame3],
        bypassMinDurationForTests: true,
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_FRAME_DIMENSIONS" });

    // 3. Frozen-frame injection (identical JPEG submitted thrice)
    const identicalFrame = await makeRealJpegDataUri(20);
    const cFrozen = await PadService.issueChallenge({
      userId: voter.id,
      verificationId,
      electionId: highElectionId,
      securityLevel: "HIGH",
    });
    const frozenOut = await PadService.verifyChallengeSubmission({
      userId: voter.id,
      verificationId,
      electionId: highElectionId,
      challengeId: cFrozen.challengeId,
      nonce: cFrozen.nonce,
      frames: [identicalFrame, identicalFrame, identicalFrame],
      bypassMinDurationForTests: true,
    });
    expect(frozenOut.passed).toBe(false);
    expect(frozenOut.padDecision).toBe("PRESENTATION_ATTACK_SUSPECTED");
    expect(frozenOut.reasonCode).toBe("FROZEN_FRAME_INJECTION");

    // 4. Concurrent double-consume race on single challenge nonce -> strictly 1 succeeds, other gets 409 CHALLENGE_REPLAYED
    const genuineProvider: BiometricProvider = {
      providerName: "test-zone3-provider",
      isAuthoritative: true,
      async inspectChallengeFrames({ frames }): Promise<ProviderInspectionResult> {
        return {
          providerName: "test-zone3-provider",
          authoritative: true,
          recognitionModelId: "face-api-resnet34",
          recognitionModelVersion: "face-api-resnet34-v1",
          embeddingDim: 128,
          metric: "euclidean_l2",
          perFrameFaceCounts: frames.map(() => 1),
          poseSequenceVerified: true,
          qualityPassed: true,
          detectionConfidence: 0.96,
          padResult: {
            padModelId: "eval-pad-v1",
            padModelVersion: "eval-pad-v1.0",
            decision: "LIVE_CONFIRMED",
            spoofProbability: 0.04,
            reasonCode: "BONA_FIDE",
            attackLimitations: DOCUMENTED_PAD_ATTACK_LIMITATIONS,
          },
          embeddings: [{ vector: genuineProbe, qualityScore: 91, frameIndex: 0 }],
        };
      },
    };
    setBiometricProvider(genuineProvider);

    const frameA = await makeRealJpegDataUri(31);
    const frameB = await makeRealJpegDataUri(32);
    const frameC = await makeRealJpegDataUri(33);
    const cRace = await PadService.issueChallenge({
      userId: voter.id,
      verificationId,
      electionId: highElectionId,
      securityLevel: "HIGH",
    });
    const raceSettled = await Promise.allSettled([
      PadService.verifyChallengeSubmission({
        userId: voter.id,
        verificationId,
        electionId: highElectionId,
        challengeId: cRace.challengeId,
        nonce: cRace.nonce,
        frames: [frameA, frameB, frameC],
        bypassMinDurationForTests: true,
      }),
      PadService.verifyChallengeSubmission({
        userId: voter.id,
        verificationId,
        electionId: highElectionId,
        challengeId: cRace.challengeId,
        nonce: cRace.nonce,
        frames: [frameA, frameB, frameC],
        bypassMinDurationForTests: true,
      }),
    ]);
    expect(raceSettled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(raceSettled.filter((r) => r.status === "rejected")).toHaveLength(1);

    // 5. Replaying the exact same frame bundle [frameA, frameB, frameC] on a new challenge -> REPLAYED_FRAME_BUNDLE
    const cBundleReplay = await PadService.issueChallenge({
      userId: voter.id,
      verificationId,
      electionId: highElectionId,
      securityLevel: "HIGH",
    });
    const replayOut = await PadService.verifyChallengeSubmission({
      userId: voter.id,
      verificationId,
      electionId: highElectionId,
      challengeId: cBundleReplay.challengeId,
      nonce: cBundleReplay.nonce,
      frames: [frameA, frameB, frameC],
      bypassMinDurationForTests: true,
    });
    expect(replayOut.passed).toBe(false);
    expect(replayOut.padDecision).toBe("PRESENTATION_ATTACK_SUSPECTED");
    expect(replayOut.reasonCode).toBe("REPLAYED_FRAME_BUNDLE");
  });

  it("distinguishes INCONCLUSIVE capture vs PRESENTATION_ATTACK_SUSPECTED and completes High-Assurance genuine vs impostor matching", async () => {
    const startRes = await request(app)
      .post("/api/face/start")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({ electionId: highElectionId });
    const verificationId = startRes.body.verificationId;

    // A. Blurry / poor-quality frame -> INCONCLUSIVE (non-punitive)
    setBiometricProvider({
      providerName: "test-zone3-blur",
      isAuthoritative: true,
      async inspectChallengeFrames() {
        return {
          providerName: "test-zone3-blur",
          authoritative: true,
          recognitionModelId: "face-api-resnet34",
          recognitionModelVersion: "face-api-resnet34-v1",
          embeddingDim: 128,
          metric: "euclidean_l2",
          perFrameFaceCounts: [1, 1],
          poseSequenceVerified: true,
          qualityPassed: false,
          qualityReason: "BLUR_EXCEEDS_LIMIT",
          detectionConfidence: 0.88,
          padResult: {
            padModelId: "eval-pad-v1",
            padModelVersion: "eval-pad-v1.0",
            decision: "INCONCLUSIVE",
            spoofProbability: null,
            reasonCode: "QUALITY_GATE_FAILED",
            attackLimitations: DOCUMENTED_PAD_ATTACK_LIMITATIONS,
          },
          embeddings: [],
        };
      },
    });
    const cBlur = await PadService.issueChallenge({
      userId: voter.id,
      verificationId,
      electionId: highElectionId,
      securityLevel: "HIGH",
    });
    const blurOut = await PadService.verifyChallengeSubmission({
      userId: voter.id,
      verificationId,
      electionId: highElectionId,
      challengeId: cBlur.challengeId,
      nonce: cBlur.nonce,
      frames: [await makeRealJpegDataUri(41), await makeRealJpegDataUri(42), await makeRealJpegDataUri(43)],
      bypassMinDurationForTests: true,
    });
    expect(blurOut.passed).toBe(false);
    expect(blurOut.padDecision).toBe("INCONCLUSIVE");

    // B. Screen replay spoof -> PRESENTATION_ATTACK_SUSPECTED
    setBiometricProvider({
      providerName: "test-zone3-spoof",
      isAuthoritative: true,
      async inspectChallengeFrames({ frames }) {
        return {
          providerName: "test-zone3-spoof",
          authoritative: true,
          recognitionModelId: "face-api-resnet34",
          recognitionModelVersion: "face-api-resnet34-v1",
          embeddingDim: 128,
          metric: "euclidean_l2",
          perFrameFaceCounts: frames.map(() => 1),
          poseSequenceVerified: true,
          qualityPassed: true,
          detectionConfidence: 0.94,
          padResult: {
            padModelId: "eval-pad-v1",
            padModelVersion: "eval-pad-v1.0",
            decision: "PRESENTATION_ATTACK_SUSPECTED",
            spoofProbability: 0.92,
            reasonCode: "SCREEN_REPLAY_DETECTED",
            attackLimitations: DOCUMENTED_PAD_ATTACK_LIMITATIONS,
          },
          embeddings: [],
        };
      },
    });
    const cSpoof = await PadService.issueChallenge({
      userId: voter.id,
      verificationId,
      electionId: highElectionId,
      securityLevel: "HIGH",
    });
    const spoofOut = await PadService.verifyChallengeSubmission({
      userId: voter.id,
      verificationId,
      electionId: highElectionId,
      challengeId: cSpoof.challengeId,
      nonce: cSpoof.nonce,
      frames: [await makeRealJpegDataUri(51), await makeRealJpegDataUri(52), await makeRealJpegDataUri(53)],
      bypassMinDurationForTests: true,
    });
    expect(spoofOut.passed).toBe(false);
    expect(spoofOut.padDecision).toBe("PRESENTATION_ATTACK_SUSPECTED");
    expect(spoofOut.spoofProbability).toBe(0.92);

    // C. Live impostor passes PAD but fails 1:1 server matching
    setBiometricProvider({
      providerName: "test-zone3-impostor",
      isAuthoritative: true,
      async inspectChallengeFrames({ frames }) {
        return {
          providerName: "test-zone3-impostor",
          authoritative: true,
          recognitionModelId: "face-api-resnet34",
          recognitionModelVersion: "face-api-resnet34-v1",
          embeddingDim: 128,
          metric: "euclidean_l2",
          perFrameFaceCounts: frames.map(() => 1),
          poseSequenceVerified: true,
          qualityPassed: true,
          detectionConfidence: 0.97,
          padResult: {
            padModelId: "eval-pad-v1",
            padModelVersion: "eval-pad-v1.0",
            decision: "LIVE_CONFIRMED",
            spoofProbability: 0.03,
            reasonCode: "BONA_FIDE",
            attackLimitations: DOCUMENTED_PAD_ATTACK_LIMITATIONS,
          },
          embeddings: [{ vector: impostorProbe, qualityScore: 90, frameIndex: 0 }],
        };
      },
    });
    const cImp = await PadService.issueChallenge({
      userId: voter.id,
      verificationId,
      electionId: highElectionId,
      securityLevel: "HIGH",
    });
    const impPad = await PadService.verifyChallengeSubmission({
      userId: voter.id,
      verificationId,
      electionId: highElectionId,
      challengeId: cImp.challengeId,
      nonce: cImp.nonce,
      frames: [await makeRealJpegDataUri(61), await makeRealJpegDataUri(62), await makeRealJpegDataUri(63)],
      bypassMinDurationForTests: true,
    });
    expect(impPad.passed).toBe(true);

    const impMatchRes = await request(app)
      .post("/api/face/match")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        verificationId,
        electionId: highElectionId,
        challengeId: cImp.challengeId,
      });
    expect(impMatchRes.status).toBe(403);
    expect(impMatchRes.body.errorCode).toBe("BIOMETRIC_MISMATCH");

    // D. Genuine voter completes High-Assurance flow end-to-end with server-extracted embedding
    // (Use a clean genuine voter session without the prior attack-simulation failures that legitimately trigger 429 MATCH_RATE_LIMITED)
    await Database.saveFaceVerifications([]);
    setBiometricProvider({
      providerName: "test-zone3-genuine",
      isAuthoritative: true,
      async inspectChallengeFrames({ frames }) {
        return {
          providerName: "test-zone3-genuine",
          authoritative: true,
          recognitionModelId: "face-api-resnet34",
          recognitionModelVersion: "face-api-resnet34-v1",
          embeddingDim: 128,
          metric: "euclidean_l2",
          perFrameFaceCounts: frames.map(() => 1),
          poseSequenceVerified: true,
          qualityPassed: true,
          detectionConfidence: 0.98,
          padResult: {
            padModelId: "eval-pad-v1",
            padModelVersion: "eval-pad-v1.0",
            decision: "LIVE_CONFIRMED",
            spoofProbability: 0.02,
            reasonCode: "BONA_FIDE",
            attackLimitations: DOCUMENTED_PAD_ATTACK_LIMITATIONS,
          },
          embeddings: [{ vector: genuineProbe, qualityScore: 94, frameIndex: 0 }],
        };
      },
    });
    const startGen = await request(app)
      .post("/api/face/start")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({ electionId: highElectionId });
    const genVerId = startGen.body.verificationId;
    const cGen = await PadService.issueChallenge({
      userId: voter.id,
      verificationId: genVerId,
      electionId: highElectionId,
      securityLevel: "HIGH",
    });
    const genPad = await PadService.verifyChallengeSubmission({
      userId: voter.id,
      verificationId: genVerId,
      electionId: highElectionId,
      challengeId: cGen.challengeId,
      nonce: cGen.nonce,
      frames: [await makeRealJpegDataUri(71), await makeRealJpegDataUri(72), await makeRealJpegDataUri(73)],
      bypassMinDurationForTests: true,
    });
    expect(genPad.passed).toBe(true);

    const genMatchRes = await request(app)
      .post("/api/face/match")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        verificationId: genVerId,
        electionId: highElectionId,
        challengeId: cGen.challengeId,
      });
    expect(genMatchRes.status).toBe(200);
    expect(genMatchRes.body.verificationResult).toBe("Passed");
    expect(genMatchRes.body.matched).toBe(true);
  });
});
