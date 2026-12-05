import { describe, it, expect, beforeAll } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import { app, computeVoterCommitment } from "../../server.js";
import { Database, User } from "../../src/db/dbService.js";
import { FaceVerificationService } from "../../services/faceVerification.service.js";

/**
 * Milestone M1 Synthetic Software Verification Suite
 * Tests API redaction, atomic DB consumption, TTL separation, GDPR multi-record deletion,
 * and post-vote identity locking. (Synthetic software tests — not real biometric accuracy evidence.)
 */
describe("M1 — Biometric API Redaction, Atomic DB Ops & Identity Lock", () => {
  let voter: User;
  let admin: User;
  let voterToken: string;
  let adminToken: string;
  const enrolledVector = Array.from({ length: 128 }, (_, i) =>
    Number((((i % 16) - 8) * 0.04).toFixed(4)),
  );

  beforeAll(async () => {
    const passHash = bcrypt.hashSync("M1StrongPass!2026#Safe", 10);
    const now = new Date().toISOString();

    voter = {
      id: "usr_m1_voter",
      fullName: "M1 Test Voter",
      username: "m1voter",
      nationalID: "M1NID001",
      email: "m1voter@test.votex.gov",
      mobile: "+9779803333331",
      passwordHash: passHash,
      role: "Voter",
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      isProfileComplete: true,
      accountStatus: "Approved",
      faceTemplate: enrolledVector,
      fingerprintHash: "deadbeef_secret_fp_hash",
      tokenVersion: 0,
      createdAt: now,
    };

    admin = {
      id: "usr_m1_admin",
      fullName: "M1 Election Officer",
      username: "m1officer",
      nationalID: "M1OFF001",
      email: "m1officer@test.votex.gov",
      mobile: "+9779803333332",
      passwordHash: passHash,
      role: "Election Officer",
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      isProfileComplete: true,
      accountStatus: "Approved",
      tokenVersion: 0,
      createdAt: now,
    };

    await Database.createUser(voter);
    await Database.createUser(admin);
    voterToken = Database.generateToken(voter);
    adminToken = Database.generateToken(admin);

    // Seed a profile containing legacy plaintext biometric fields to verify API redaction
    const profiles = Database.getUserProfiles();
    profiles.push({
      id: "prof_m1_voter",
      userId: voter.id,
      fullName: voter.fullName,
      faceTemplate: enrolledVector,
      faceEmbedding: enrolledVector,
      fingerprintHash: "secret_profile_fp_hash",
      isProfileComplete: true,
      createdAt: now,
    } as any);
    await Database.saveUserProfiles(profiles);

    // Seed an active face verification record containing a legacy raw faceTemplate
    await Database.upsertFaceVerification({
      id: "face_m1_legacy_active",
      userId: voter.id,
      electionId: "elec_m1_redaction",
      faceTemplate: enrolledVector,
      faceImage: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
      verificationStatus: "Pending",
      verificationResult: "Pending",
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      createdAt: now,
    });
  });

  it("strips faceTemplate, faceEmbedding, and fingerprintHash from GET /api/profile/my-profile", async () => {
    const res = await request(app)
      .get("/api/profile/my-profile")
      .set("Authorization", `Bearer ${voterToken}`);

    expect(res.status).toBe(200);
    expect(res.body.user?.faceTemplate).toBeUndefined();
    expect(res.body.user?.faceEmbedding).toBeUndefined();
    expect(res.body.user?.fingerprintHash).toBeUndefined();
    expect(res.body.profile?.faceTemplate).toBeUndefined();
    expect(res.body.profile?.faceEmbedding).toBeUndefined();
    expect(res.body.profile?.fingerprintHash).toBeUndefined();
    expect(res.body.faceVerification?.faceTemplate).toBeUndefined();
    expect(res.body.faceVerification?.faceEmbedding).toBeUndefined();
  });

  it("strips faceTemplate and fingerprintHash from GET /api/auth/me and GET /api/voters/:id/profile", async () => {
    const authMe = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${voterToken}`);
    expect(authMe.status).toBe(200);
    expect(authMe.body.user?.faceTemplate).toBeUndefined();
    expect(authMe.body.user?.faceEmbedding).toBeUndefined();
    expect(authMe.body.user?.fingerprintHash).toBeUndefined();

    const profMe = await request(app)
      .get("/api/profile/me")
      .set("Authorization", `Bearer ${voterToken}`);
    expect(profMe.status).toBe(200);
    expect(profMe.body.user?.faceTemplate).toBeUndefined();
    expect(profMe.body.profile?.faceTemplate).toBeUndefined();
    expect(profMe.body.profile?.faceEmbedding).toBeUndefined();
    expect(profMe.body.profile?.fingerprintHash).toBeUndefined();

    const adminView = await request(app)
      .get(`/api/voters/${voter.id}/profile`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(adminView.status).toBe(200);
    expect(adminView.body.profile?.faceTemplate).toBeUndefined();
    expect(adminView.body.profile?.faceEmbedding).toBeUndefined();
    expect(adminView.body.profile?.fingerprintHash).toBeUndefined();
  });

  it("strips faceTemplate and faceImage from GET /api/face/history and POST /api/face/start active session", async () => {
    const historyRes = await request(app)
      .get("/api/face/history")
      .set("Authorization", `Bearer ${voterToken}`);
    expect(historyRes.status).toBe(200);
    expect(Array.isArray(historyRes.body.items)).toBe(true);
    expect(historyRes.body.items.length).toBeGreaterThan(0);
    for (const item of historyRes.body.items) {
      expect(item.faceTemplate).toBeUndefined();
      expect(item.faceEmbedding).toBeUndefined();
      expect(item.faceImage).toBeUndefined();
      expect(item.capturedImageHash).toBeUndefined();
    }

    const startRes = await request(app)
      .post("/api/face/start")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({ electionId: "elec_m1_redaction" });
    expect(startRes.status).toBe(200);
    expect(startRes.body.session?.faceTemplate).toBeUndefined();
    expect(startRes.body.session?.faceImage).toBeUndefined();
  });

  it("preserves null expiresAt on enrollment/rejected records instead of stamping 15-min TTL", async () => {
    const enrollmentId = "face_m1_enroll_no_ttl";
    await Database.upsertFaceVerification({
      id: enrollmentId,
      userId: voter.id,
      electionId: null,
      verificationStatus: "enrolled",
      expiresAt: null,
      createdAt: new Date().toISOString(),
    });

    const stored = Database.getFaceVerifications().find((r: any) => r.id === enrollmentId) as any;
    expect(stored).toBeDefined();
    expect(stored.expiresAt).toBeNull();
    expect(stored.retentionExpiresAt).toBeInstanceOf(Date);
  });

  it("prevents concurrent double-consumption via atomic consumeFaceVerificationAtomic", async () => {
    const verId = "face_m1_atomic_race";
    await Database.upsertFaceVerification({
      id: verId,
      userId: voter.id,
      electionId: "elec_m1_race",
      verificationStatus: "Verified",
      verificationResult: "Passed",
      similarityScore: 0.91,
      matchScore: 0.91,
      livenessScore: 95,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      consumedAt: null,
      createdAt: new Date().toISOString(),
    });

    const results = await Promise.all([
      FaceVerificationService.consumeAtomic(verId, voter.id, "elec_m1_race"),
      FaceVerificationService.consumeAtomic(verId, voter.id, "elec_m1_race"),
      FaceVerificationService.consumeAtomic(verId, voter.id, "elec_m1_race"),
    ]);

    const succeeded = results.filter(Boolean);
    expect(succeeded).toHaveLength(1);
    expect(FaceVerificationService.findUsableVerification(voter.id, "elec_m1_race", verId)).toBeUndefined();
  });

  it("enforces post-vote identity lock when vote used HMAC-keyed voter commitment", async () => {
    const elections = Database.getElections();
    const targetElection = elections[0];
    expect(targetElection).toBeDefined();

    const votes = Database.getVotes();
    votes.push({
      id: "vote_m1_hmac_lock",
      electionId: targetElection.id,
      candidateId: "cand_dummy",
      anonymousVoterHash: computeVoterCommitment(voter.id, targetElection.id),
      timestamp: new Date().toISOString(),
      encryptedBallot: "iv:tag:cipher",
      sha256Hash: "hash",
      digitalSignature: "sig",
    });
    await Database.saveVotes(votes);

    // Attempt to overwrite faceTemplate via POST /api/profile/complete must be blocked with 403
    const altTemplate = Array.from({ length: 128 }, () => 0.25);
    const lockRes = await request(app)
      .post("/api/profile/complete")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        fullName: voter.fullName,
        email: voter.email,
        mobile: voter.mobile,
        address: "Kathmandu",
        faceTemplate: altTemplate,
      });
    expect(lockRes.status).toBe(403);

    // Attempt to overwrite via POST /api/profile/save-progress must also be blocked with 403
    const progressRes = await request(app)
      .post("/api/profile/save-progress")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({ faceTemplate: altTemplate });
    expect(progressRes.status).toBe(403);
  });

  it("removes ALL biometric verification records on GDPR deleteBiometricDataForUser", async () => {
    const tempUserId = "usr_m1_gdpr_delete";
    await Database.createUser({
      id: tempUserId,
      fullName: "GDPR User",
      username: "gdpruser",
      nationalID: "GDPR001",
      email: "gdpr@test.votex.gov",
      mobile: "+9779803333399",
      passwordHash: voter.passwordHash,
      role: "Voter",
      isProfileComplete: true,
      faceTemplate: enrolledVector,
    });

    await Database.upsertFaceVerification({
      id: "face_gdpr_1",
      userId: tempUserId,
      electionId: "elec_1",
      verificationStatus: "Verified",
      createdAt: new Date().toISOString(),
    });
    await Database.upsertFaceVerification({
      id: "face_gdpr_2",
      userId: tempUserId,
      electionId: "elec_2",
      verificationStatus: "Rejected",
      createdAt: new Date().toISOString(),
    });

    const deleted = await Database.deleteBiometricDataForUser(tempUserId);
    expect(deleted).toBe(true);

    const remaining = Database.getFaceVerifications().filter((r) => r.userId === tempUserId);
    expect(remaining).toHaveLength(0);
    const updatedUser = await Database.getUserById(tempUserId);
    expect(updatedUser?.faceTemplate).toEqual([]);
  });
});
