import { describe, it, expect, afterEach } from "vitest";
import http from "http";
import crypto from "crypto";
import sharp from "sharp";
import request from "supertest";
import { app } from "../../server.js";
import { Database } from "../../src/db/dbService.js";
import { CacheService } from "../../services/cache.service.js";
import { FrameSanitizerService } from "../../services/frameSanitizer.service.js";
import {
  ExternalHttpBiometricProvider,
  setBiometricProvider,
} from "../../services/biometricProvider.service.js";
import { PadService } from "../../services/pad.service.js";
import { FaceVerificationService } from "../../services/faceVerification.service.js";
import { FraudDetectionService } from "../../services/fraudDetection.service.js";
import { FallbackVerificationService } from "../../services/fallbackVerification.service.js";
import bcrypt from "bcryptjs";

async function makePatternJpeg(seed: number, width = 360, height = 280): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      raw[idx] = (x * 3 + seed * 17) % 256;
      raw[idx + 1] = (y * 5 + seed * 29) % 256;
      raw[idx + 2] = ((x + y) * 7 + seed * 41) % 256;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 88 })
    .toBuffer();
}

function toJpegDataUri(buf: Buffer): string {
  return `data:image/jpeg;base64,${buf.toString("base64")}`;
}

describe("Stage D — Face Verification, Frame Sanitizer & Zone 3 Provider Trust", () => {
  afterEach(() => {
    setBiometricProvider(null);
    delete process.env.BIOMETRIC_VAULT_MODE;
    delete process.env.ALLOW_BROWSER_ONLY_BIOMETRICS;
  });

  it("defeats 1-byte EXIF/COM mutation bypasses on frozen-frame and bundle-replay detection, and rejects post-rotation oversized images", async () => {
    const baseJpeg = await makePatternJpeg(7);
    // Append a trailing comment/padding byte after EOI (FF D9) so raw bytes differ while pixels are identical
    const exifMutatedJpeg = Buffer.concat([baseJpeg, Buffer.from([0x00, 0x42, 0x99])]);
    expect(
      crypto.createHash("sha256").update(baseJpeg).digest("hex"),
    ).not.toBe(crypto.createHash("sha256").update(exifMutatedJpeg).digest("hex"));

    const result = await FrameSanitizerService.sanitizeFrameBundle([
      toJpegDataUri(baseJpeg),
      toJpegDataUri(exifMutatedJpeg),
    ]);

    // Canonical cleanBuffer hash AND raw pixel hash MUST be identical despite raw metadata mutation!
    expect(result.frames[0].sha256).toBe(result.frames[1].sha256);
    expect(result.frames[0].pixelSha256).toBe(result.frames[1].pixelSha256);
    expect(result.allFramesIdentical).toBe(true);

    // Pre-rotation 1920x1080 with EXIF Orientation=6 rotates to 1080x1920 (> maxFrameHeight 1080) -> MUST FAIL 400!
    const wideRaw = Buffer.alloc(1920 * 1080 * 3, 120);
    const rotatedOversize = await sharp(wideRaw, {
      raw: { width: 1920, height: 1080, channels: 3 },
    })
      .withMetadata({ orientation: 6 })
      .jpeg({ quality: 50 })
      .toBuffer();
    const otherJpeg = await makePatternJpeg(11);

    await expect(
      FrameSanitizerService.sanitizeFrameBundle([
        toJpegDataUri(rotatedOversize),
        toJpegDataUri(otherJpeg),
      ]),
    ).rejects.toMatchObject({
      status: 400,
      code: "INVALID_FRAME_DIMENSIONS",
    });
  });

  it("authenticates Zone 3 responses via HMAC-SHA256, rejects redirects & unsigned/tampered/invalid responses, and enforces spoofProbability thresholds", async () => {
    const secret = "stage_d_test_provider_hmac_secret_min_32_chars_0001";
    let mode: "unsigned" | "bad_sig" | "redirect" | "empty_faces" | "high_spoof" | "valid" =
      "unsigned";

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (mode === "redirect") {
          res.writeHead(302, { Location: "http://127.0.0.1:9999/evil" });
          res.end();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const reqNonce = String(req.headers["x-votex-nonce"] || "");
        const respTs = Date.now().toString();
        const unitVec = Array.from({ length: 128 }, (_, i) => (i === 0 ? 1 : 0));

        const payload = {
          challengeId: body.challengeId,
          providerName: "test-zone3",
          authoritative: true,
          recognitionModelId: "face-api-resnet34",
          recognitionModelVersion: "face-api-resnet34-v1",
          embeddingDim: 128,
          metric: "euclidean_l2",
          perFrameFaceCounts: mode === "empty_faces" ? [] : body.frames.map(() => 1),
          detectionConfidence: 0.96,
          poseSequenceVerified: true,
          qualityPassed: true,
          padResult: {
            decision: "LIVE_CONFIRMED",
            padModelVersion: "pad-test-v1",
            spoofProbability: mode === "high_spoof" ? 0.99 : 0.05,
            reasonCode: "OK",
          },
          embeddings: [{ vector: unitVec, qualityScore: 92, frameIndex: 0 }],
        };
        const respBody = JSON.stringify(payload);
        const validSig = crypto
          .createHmac("sha256", secret)
          .update(`${respTs}|${reqNonce}|${body.challengeId}|${respBody}`)
          .digest("hex");

        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (mode !== "unsigned") {
          headers["X-VoTex-Response-Timestamp"] = respTs;
          headers["X-VoTex-Response-Signature"] =
            mode === "bad_sig" ? "0".repeat(64) : validSig;
        }
        res.writeHead(200, headers);
        res.end(respBody);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const provider = new ExternalHttpBiometricProvider({
      endpoint: `http://127.0.0.1:${addr.port}`,
      hmacSecret: secret,
    });

    try {
      const f1 = await makePatternJpeg(21);
      const f2 = await makePatternJpeg(22);
      const bundle = await FrameSanitizerService.sanitizeFrameBundle([
        toJpegDataUri(f1),
        toJpegDataUri(f2),
      ]);

      // 1. Unsigned response rejected
      mode = "unsigned";
      await expect(
        provider.inspectChallengeFrames({
          challengeId: "chl_1",
          expectedActions: ["turn_left", "blink_natural"],
          frames: bundle.frames,
        }),
      ).rejects.toMatchObject({ status: 502, code: "PROVIDER_RESPONSE_UNAUTHENTICATED" });

      // 2. Bad response HMAC rejected
      mode = "bad_sig";
      await expect(
        provider.inspectChallengeFrames({
          challengeId: "chl_2",
          expectedActions: ["turn_left", "blink_natural"],
          frames: bundle.frames,
        }),
      ).rejects.toMatchObject({ status: 502, code: "PROVIDER_RESPONSE_SIGNATURE_INVALID" });

      // 3. HTTP 302 redirect rejected
      mode = "redirect";
      await expect(
        provider.inspectChallengeFrames({
          challengeId: "chl_3",
          expectedActions: ["turn_left", "blink_natural"],
          frames: bundle.frames,
        }),
      ).rejects.toMatchObject({ status: 502, code: "BIOMETRIC_PROVIDER_REDIRECT_REJECTED" });

      // 4. Empty perFrameFaceCounts schema-rejected
      mode = "empty_faces";
      await expect(
        provider.inspectChallengeFrames({
          challengeId: "chl_4",
          expectedActions: ["turn_left", "blink_natural"],
          frames: bundle.frames,
        }),
      ).rejects.toMatchObject({ status: 502, code: "PROVIDER_RESPONSE_INVALID" });

      // 5. Signed response claiming LIVE_CONFIRMED with spoofProbability=0.99 MUST be overridden by PadService!
      mode = "high_spoof";
      setBiometricProvider(provider);
      const userId = `usr_std_spoof_${Date.now()}`;
      const electionId = `elec_std_spoof_${Date.now()}`;
      const verId = `face_std_${crypto.randomUUID()}`;
      await Database.upsertFaceVerification({
        id: verId,
        userId,
        electionId,
        verificationStatus: "Pending",
        verificationResult: "Pending",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        consumedAt: null,
        createdAt: new Date().toISOString(),
      });
      const ch = await PadService.issueChallenge({
        userId,
        verificationId: verId,
        electionId,
        securityLevel: "STANDARD",
      });
      const f3 = await makePatternJpeg(23);
      const f4 = await makePatternJpeg(24);
      const spoofResult = await PadService.verifyChallengeSubmission({
        userId,
        verificationId: verId,
        electionId,
        challengeId: ch.challengeId,
        nonce: ch.nonce,
        frames: [toJpegDataUri(f3), toJpegDataUri(f4)],
        bypassMinDurationForTests: true,
      });
      expect(spoofResult.passed).toBe(false);
      expect(spoofResult.padDecision).toBe("PRESENTATION_ATTACK_SUSPECTED");
      expect(spoofResult.reasonCode).toBe("SPOOF_PROBABILITY_EXCEEDED");

      // 6. Multi-byte UTF-8 nonce MUST return 403 CHALLENGE_NONCE_INVALID (never RangeError)
      const ch2 = await PadService.issueChallenge({
        userId,
        verificationId: verId,
        electionId,
        securityLevel: "STANDARD",
      });
      const multiByteNonce = "é".repeat(64);
      await expect(
        PadService.verifyChallengeSubmission({
          userId,
          verificationId: verId,
          electionId,
          challengeId: ch2.challengeId,
          nonce: multiByteNonce,
          frames: [toJpegDataUri(f3), toJpegDataUri(f4)],
          bypassMinDurationForTests: true,
        }),
      ).rejects.toMatchObject({ status: 403, code: "CHALLENGE_NONCE_INVALID" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("closes verifyFace cache-hit bypass on HIGH elections, enforces BIOMETRIC_VAULT_MODE=strict, and allows approved fallback after fraud lockout", async () => {
    const voterId = `usr_std_cache_${Date.now()}`;
    const electionId = `elec_std_high_${Date.now()}`;
    const legacyVec = Array.from({ length: 128 }, (_, i) => (i === 0 ? 0.9 : 0.05));

    const users = Database.getUsers();
    const voter: any = {
      id: voterId,
      fullName: "Stage D Voter",
      username: voterId,
      email: `${voterId}@test.votex.gov`,
      mobile: "+9779801112233",
      nationalID: `NID_${voterId}`,
      passwordHash: await bcrypt.hash("VoterPass123!", 4),
      role: "Voter",
      isVerified: true,
      isApproved: true,
      isProfileComplete: true,
      isSuspended: false,
      accountStatus: "Active",
      faceTemplate: legacyVec, // Legacy plaintext only — NO vault envelope!
      tokenVersion: 1,
      createdAt: new Date().toISOString(),
    };
    const officer1: any = {
      ...voter,
      id: `off1_${Date.now()}`,
      username: `off1_${Date.now()}`,
      email: `off1_${Date.now()}@test.votex.gov`,
      nationalID: `NID_OFF1_${Date.now()}`,
      role: "Election Officer",
    };
    const officer2: any = {
      ...voter,
      id: `off2_${Date.now()}`,
      username: `off2_${Date.now()}`,
      email: `off2_${Date.now()}@test.votex.gov`,
      nationalID: `NID_OFF2_${Date.now()}`,
      role: "Administrator",
      passwordHash: await bcrypt.hash("ApproverPass123!", 4),
    };
    users.push(voter, officer1, officer2);
    await Database.saveUsers(users);

    const elections = Database.getElections();
    elections.push({
      id: electionId,
      title: "High-Assurance Election",
      description: "Test",
      status: "Active",
      isActive: true,
      type: "Federal",
      startDate: new Date(Date.now() - 3600_000).toISOString(),
      endDate: new Date(Date.now() + 3600_000).toISOString(),
      resultsPublished: false,
      securityLevel: "HIGH",
      totalVotes: 0,
      createdAt: new Date().toISOString(),
    });
    await Database.saveElections(elections);

    // 1. BIOMETRIC_VAULT_MODE=strict MUST NOT fall back to legacy plaintext user.faceTemplate!
    process.env.BIOMETRIC_VAULT_MODE = "strict";
    const strictTemplate = await FaceVerificationService.getTemplate(voterId);
    expect(strictTemplate).toBeNull();

    // 2. verifyFace cache-hit bypass CLOSED: browser_non_authoritative session in CacheService
    // MUST be rejected (403) on HIGH election!
    const browserSessionId = `face_browser_only_${crypto.randomUUID()}`;
    await Database.upsertFaceVerification({
      id: browserSessionId,
      userId: voterId,
      electionId,
      verificationStatus: "Verified",
      verificationResult: "Passed",
      assuranceMode: "browser_non_authoritative",
      livenessPassed: true,
      similarityScore: 0.95,
      verifiedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      consumedAt: null,
      createdAt: new Date().toISOString(),
    });
    await CacheService.set(
      `face_verify:${voterId}:${electionId}`,
      JSON.stringify({ id: browserSessionId }),
      300,
    );

    const voterJwt = Database.generateToken(voter);
    const cacheBypassRes = await request(app)
      .post(`/api/elections/${electionId}/voting-token`)
      .set("Authorization", `Bearer ${voterJwt}`)
      .send({ faceVerificationId: browserSessionId });
    expect(cacheBypassRes.status).toBe(403);

    // 3. Even if voter is flagged for biometric retry failures, an officer-approved dual-control
    // fallback token MUST still work (no disenfranchisement lockout trap)!
    await FraudDetectionService.flagUser(voterId, { reason: "HIGH_VERIFICATION_FAILURE_RATE" });
    const reqRec = await FallbackVerificationService.requestFallback({
      voter,
      electionId,
      reason: "inconclusive_biometric",
      notes: "Repeated webcam failure",
    });
    await FallbackVerificationService.recordIntakeReview({
      requestId: reqRec.id,
      officer: officer1,
      recommendApprove: true,
      notes: "Physical NID checked",
    });
    const approved = await FallbackVerificationService.approveWithDualControl({
      requestId: reqRec.id,
      approver: officer2,
      approve: true,
      stepUpPassword: "ApproverPass123!",
      notes: "Dual control approved",
    });

    const fallbackTokenRes = await request(app)
      .post(`/api/elections/${electionId}/voting-token`)
      .set("Authorization", `Bearer ${voterJwt}`)
      .send({ fallbackToken: approved.fallbackToken });
    expect(fallbackTokenRes.status).toBe(200);
    expect(fallbackTokenRes.body.votingToken).toMatch(/^vtk_/);
  });
});
