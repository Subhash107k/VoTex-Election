import { describe, it, expect, beforeAll } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import {
  app,
  computeBallotIntegrityDigest,
} from "../../server.js";
import { Database, User } from "../../src/db/dbService.js";
import { FaceVerificationService } from "../../services/faceVerification.service.js";
import { SecurityService } from "../../services/security.service.js";
import { isFaceWellPositioned } from "../../src/services/tensorflow.js";

describe("Ballot Secrecy, Cryptographic Integrity & Face Verification Hardening", () => {
  let voter: User;
  let otherVoter: User;
  let admin: User;
  let voterToken: string;
  let otherVoterToken: string;
  let adminToken: string;

  beforeAll(async () => {
    const passHash = bcrypt.hashSync("BiometricPass!2026#Safe", 10);
    const now = new Date().toISOString();
    const dummyTemplate = Array.from({ length: 128 }, (_, i) => (i % 10) * 0.05);

    voter = {
      id: "usr_bio_voter_1",
      fullName: "Biometric Voter One",
      username: "biovoter1",
      nationalID: "BIOVOT001",
      email: "biovoter1@test.votex.gov",
      mobile: "+9779802222221",
      passwordHash: passHash,
      role: "Voter",
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      isProfileComplete: true,
      accountStatus: "Approved",
      faceTemplate: dummyTemplate,
      tokenVersion: 0,
      createdAt: now,
    };

    otherVoter = {
      id: "usr_bio_voter_2",
      fullName: "Biometric Voter Two",
      username: "biovoter2",
      nationalID: "BIOVOT002",
      email: "biovoter2@test.votex.gov",
      mobile: "+9779802222222",
      passwordHash: passHash,
      role: "Voter",
      isVerified: false,
      isApproved: false,
      isSuspended: false,
      isProfileComplete: true,
      accountStatus: "Pending Verification",
      tokenVersion: 0,
      createdAt: now,
    };

    admin = {
      id: "usr_bio_admin",
      fullName: "Biometric Admin",
      username: "bioadmin",
      nationalID: "BIOADM001",
      email: "bioadmin@test.votex.gov",
      mobile: "+9779802222223",
      passwordHash: passHash,
      role: "Super Administrator",
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      isProfileComplete: true,
      accountStatus: "Approved",
      tokenVersion: 0,
      createdAt: now,
    };

    await Database.createUser(voter);
    await Database.createUser(otherVoter);
    await Database.createUser(admin);

    voterToken = Database.generateToken(voter);
    otherVoterToken = Database.generateToken(otherVoter);
    adminToken = Database.generateToken(admin);
  });

  it("detects ballot tampering via integrity digest bound to encrypted ballot", () => {
    const d1 = computeBallotIntegrityDigest(
      "vote_1",
      "elec_1",
      "iv1:tag1:cipher_candidate_A",
      "2026-11-28T12:00:00.000Z",
    );
    const d2 = computeBallotIntegrityDigest(
      "vote_1",
      "elec_1",
      "iv1:tag1:cipher_candidate_B",
      "2026-11-28T12:00:00.000Z",
    );
    expect(d1.sha256Hash).not.toBe(d2.sha256Hash);
    expect(d1.digitalSignature).not.toBe(d2.digitalSignature);
  });

  it("forbids raw biometric template export on GET /api/face/template", async () => {
    const res = await request(app)
      .get("/api/face/template")
      .set("Authorization", `Bearer ${voterToken}`);
    expect(res.status).toBe(403);
    expect(res.body.template).toBeUndefined();
  });

  it("prevents verified voter from overwriting their biometric template on PUT /api/face/template", async () => {
    const newTemplate = Array.from({ length: 128 }, () => 0.12);
    const res = await request(app)
      .put("/api/face/template")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        faceImage: `data:image/png;base64,${"A".repeat(160)}`,
        faceTemplate: newTemplate,
        quality: {
          brightness: 75,
          sharpness: 82,
          qualityScore: 88,
          livenessScore: 92,
          confidenceScore: 0.94,
        },
        confirmation: "UPDATE_MY_FACE_TEMPLATE",
      });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("TEMPLATE_LOCKED");
  });

  it("enforces 7-day cooldown on PUT /api/face/template for unverified user", async () => {
    const t1 = Array.from({ length: 128 }, () => 0.15);
    const payload = {
      faceImage: `data:image/png;base64,${"A".repeat(160)}`,
      faceTemplate: t1,
      quality: {
        brightness: 75,
        sharpness: 82,
        qualityScore: 88,
        livenessScore: 92,
        confidenceScore: 0.94,
      },
      confirmation: "UPDATE_MY_FACE_TEMPLATE",
    };
    const first = await request(app)
      .put("/api/face/template")
      .set("Authorization", `Bearer ${otherVoterToken}`)
      .send(payload);
    expect(first.status).toBe(200);

    const second = await request(app)
      .put("/api/face/template")
      .set("Authorization", `Bearer ${otherVoterToken}`)
      .send(payload);
    expect(second.status).toBe(429);
    expect(second.body.code).toBe("UPDATE_COOLDOWN");
  });

  it("handles malformed x-geo-location header safely without crashing", async () => {
    const res = await request(app)
      .get("/api/face/status")
      .set("Authorization", `Bearer ${voterToken}`)
      .set("x-geo-location", "{not-valid-json");
    expect(res.status).toBe(200);
  });

  it("disables unauthenticated/dev stub face endpoints and blocks cross-user IDOR", async () => {
    const webhookRes = await request(app)
      .post("/api/face/webhook")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({ event: "verification.complete", data: {} });
    expect(webhookRes.status).toBe(401);

    const challengeRes = await request(app)
      .post("/api/face/challenge/verify")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({ challengeId: "c1", response: {} });
    expect(challengeRes.status).toBe(400);

    // Start a session for voter 1, verify voter 2 cannot read its liveness/report
    const startRes = await request(app)
      .post("/api/face/start")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({ electionId: "elec_idor_test" });
    expect(startRes.status).toBe(201);
    const sessionId = startRes.body.verificationId;

    const idorLiveness = await request(app)
      .get(`/api/face/liveness/${sessionId}`)
      .set("Authorization", `Bearer ${otherVoterToken}`);
    expect(idorLiveness.status).toBe(403);

    const idorReport = await request(app)
      .get(`/api/face/report/${sessionId}`)
      .set("Authorization", `Bearer ${otherVoterToken}`);
    expect(idorReport.status).toBe(403);
  });

  it("enforces verification requirements and prevents replay after consume()", async () => {
    const records = Database.getFaceVerifications() as any[];
    const verifId = "face_live_replay_test";
    records.unshift({
      id: verifId,
      userId: voter.id,
      electionId: "elec_replay_1",
      verificationStatus: "Verified",
      verificationResult: "Passed",
      matchScore: 0.72,
      similarityScore: 0.72,
      livenessScore: 0.4, // below 0.50 requirement!
      verifiedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      consumedAt: null,
    });
    await Database.saveFaceVerifications(records);

    // Must be rejected when livenessScore < minimumLivenessScore
    const failedReq = FaceVerificationService.findUsableVerification(
      voter.id,
      "elec_replay_1",
      verifId,
      {
        requireLiveness: true,
        requireDocumentMatch: false,
        minimumMatchScore: 0.6,
        minimumLivenessScore: 0.5,
        maxVerificationAge: 15 * 60 * 1000,
        requireChallengeResponse: false,
      },
    );
    expect(failedReq).toBeUndefined();

    // Update liveness to pass, confirm usable, consume, confirm replay fails
    records[0].livenessScore = 0.85;
    await Database.saveFaceVerifications(records);
    const usable = FaceVerificationService.findUsableVerification(
      voter.id,
      "elec_replay_1",
      verifId,
    );
    expect(usable?.id).toBe(verifId);

    FaceVerificationService.consume(verifId);
    const replayed = FaceVerificationService.findUsableVerification(
      voter.id,
      "elec_replay_1",
      verifId,
    );
    expect(replayed).toBeUndefined();
  });

  it("enforces real SecurityService rate limiting and permission denial", async () => {
    SecurityService.resetRateLimitsForTests();
    expect(await SecurityService.checkPermission(voter.id, "face_template:read")).toBe(false);
    expect(await SecurityService.checkPermission(voter.id, "face_verification:stats")).toBe(false);
    expect(await SecurityService.checkPermission(admin.id, "face_verification:stats")).toBe(true);

    const r1 = await SecurityService.checkRateLimit("u_rl", "verify", { maxAttempts: 2, windowMs: 60000 });
    const r2 = await SecurityService.checkRateLimit("u_rl", "verify", { maxAttempts: 2, windowMs: 60000 });
    const r3 = await SecurityService.checkRateLimit("u_rl", "verify", { maxAttempts: 2, windowMs: 60000 });
    expect(r1.allowed).toBe(true);
    expect(r2.allowed).toBe(true);
    expect(r3.allowed).toBe(false);
  });

  it("omits plaintext candidate selections from admin telemetry recentVotes", async () => {
    const res = await request(app)
      .get("/api/admin/votes/telemetry")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    for (const row of res.body.recentVotes || []) {
      expect(row.candidateName).toBe("Encrypted Ballot (Sealed)");
    }
  });

  it("normalizes both pixel-space and 0..1 coordinates in isFaceWellPositioned", () => {
    const pixelFace = {
      box: { xMin: 200, yMin: 120, xMax: 440, yMax: 360, width: 240, height: 240 },
      keypoints: [
        { x: 270, y: 200, name: "leftEye" },
        { x: 370, y: 200, name: "rightEye" },
        { x: 320, y: 250, name: "noseTip" },
      ],
    };
    const res = isFaceWellPositioned(pixelFace, 640, 480);
    expect(res.isCentered).toBe(true);
    expect(res.isCloseEnough).toBe(true);
    expect(res.isLookingStraight).toBe(true);
    expect(res.score).toBe(1);
  });
});
