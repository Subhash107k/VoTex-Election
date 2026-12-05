import { describe, it, expect, beforeEach } from "vitest";
import request from "supertest";
import crypto from "crypto";
import { app } from "../../server.js";
import { Database } from "../../src/db/dbService.js";
import { BallotBoxService } from "../../services/ballotBox.service.js";
import { FaceVerificationService } from "../../services/faceVerification.service.js";

async function seedUser(overrides: Record<string, any>) {
  const users = Database.getUsers();
  const idx = users.findIndex((u) => u.id === overrides.id);
  const record: any = {
    id: overrides.id,
    fullName: overrides.fullName || "Stage C Voter",
    username: overrides.username || overrides.id,
    email: overrides.email || `${overrides.id}@test.votex.gov`,
    mobile: overrides.mobile || "+9779800000001",
    nationalID: overrides.nationalID || `NID_${overrides.id}`,
    passwordHash: "$2a$10$dummyhashdummyhashdummyhashdummyhashdummyhashdummy",
    role: overrides.role || "Voter",
    isVerified: true,
    isApproved: true,
    isProfileComplete: true,
    isSuspended: false,
    accountStatus: "Active",
    tokenVersion: 1,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
  if (idx >= 0) users[idx] = record;
  else users.push(record);
  await Database.saveUsers(users);
  return record;
}

async function seedElectionAndCandidates(
  electionId: string,
  status: "Active" | "Closed" = "Active",
) {
  const elections = Database.getElections();
  const el: any = {
    id: electionId,
    title: `Stage C Election ${electionId}`,
    description: "Anonymous Ballot Security Test Election",
    status,
    isActive: status === "Active",
    type: "Federal",
    startDate: new Date(Date.now() - 3600_000).toISOString(),
    endDate: new Date(Date.now() + 3600_000).toISOString(),
    resultsPublished: false,
    securityLevel: "STANDARD",
    totalVotes: 0,
    createdAt: new Date().toISOString(),
  };
  const eIdx = elections.findIndex((e) => e.id === electionId);
  if (eIdx >= 0) elections[eIdx] = el;
  else elections.push(el);
  await Database.saveElections(elections);

  const candidates = Database.getCandidates();
  const candA: any = {
    id: `cand_a_${electionId}`,
    electionId,
    name: "Candidate Alpha",
    party: "Party A",
    photoUrl: "https://example.com/a.jpg",
    manifestoText: "Manifesto A",
    status: "Approved",
    candidateStatus: "Approved",
    isVisible: true,
    voteCount: 0,
  };
  const candB: any = {
    id: `cand_b_${electionId}`,
    electionId,
    name: "Candidate Beta",
    party: "Party B",
    photoUrl: "https://example.com/b.jpg",
    manifestoText: "Manifesto B",
    status: "Approved",
    candidateStatus: "Approved",
    isVisible: true,
    voteCount: 0,
  };
  for (const c of [candA, candB]) {
    const idx = candidates.findIndex((x) => x.id === c.id);
    if (idx >= 0) candidates[idx] = c;
    else candidates.push(c);
  }
  await Database.saveCandidates(candidates);
  return { election: el, candA, candB };
}

async function seedUsableFaceVerification(
  userId: string,
  electionId: string,
  expiresOffsetMs = 10 * 60 * 1000,
) {
  const id = `face_stc_${crypto.randomUUID()}`;
  const now = new Date();
  await Database.upsertFaceVerification({
    id,
    userId,
    electionId,
    verificationStatus: "Verified",
    verificationResult: "Passed",
    verificationMethod: "server-pad-match",
    assuranceMode: "server_authoritative",
    padDecision: "LIVE_CONFIRMED",
    livenessPassed: true,
    similarityScore: 0.94,
    threshold: 0.5,
    verifiedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + expiresOffsetMs).toISOString(),
    retentionExpiresAt: new Date(now.getTime() + 30 * 86400_000).toISOString(),
    consumedAt: null,
    createdAt: now.toISOString(),
  });
  return id;
}

describe("Stage C — Ballot Anonymity, Cryptographic Integrity, Atomic Auth & Duplicate Prevention", () => {
  const voterId = "usr_stagec_voter_1";
  const adminId = "usr_stagec_admin_1";
  let voterJwt: string;
  let adminJwt: string;

  beforeEach(async () => {
    const voter = await seedUser({ id: voterId, role: "Voter" });
    const admin = await seedUser({ id: adminId, role: "Super Administrator" });
    voterJwt = Database.generateToken(voter);
    adminJwt = Database.generateToken(admin);
  });

  it("enforces two-step unlinkable voting, zero plaintext candidateId, zero dispatch/ballot join, and sealed live counts", async () => {
    const electionId = `elec_stc_anon_${Date.now()}`;
    const { election, candA } = await seedElectionAndCandidates(electionId, "Active");
    const faceVerificationId = await seedUsableFaceVerification(voterId, electionId);

    // Phase 1 (Authenticated): Issue unlinkable voting token
    const tokenRes = await request(app)
      .post(`/api/elections/${electionId}/voting-token`)
      .set("Authorization", `Bearer ${voterJwt}`)
      .send({ faceVerificationId });

    expect(tokenRes.status).toBe(200);
    expect(tokenRes.body.success).toBe(true);
    expect(tokenRes.body.votingToken).toMatch(/^vtk_[0-9a-f]{64}$/);
    expect(tokenRes.body.participationCode).toMatch(/^PRT-[0-9A-F]{12}$/);
    expect(tokenRes.headers["cache-control"]).toContain("no-store");

    // Authorization MUST already be atomically consumed in Phase 1
    const consumedSession = Database.getFaceVerifications().find(
      (r: any) => r.id === faceVerificationId,
    );
    expect(consumedSession?.consumedAt).toBeTruthy();

    // Phase 2 (UNAUTHENTICATED — ZERO Authorization header!): Cast anonymous ballot
    const castRes = await request(app)
      .post("/api/ballots/cast")
      .send({
        electionId,
        votingToken: tokenRes.body.votingToken,
        candidateId: candA.id,
      });

    expect(castRes.status).toBe(200);
    expect(castRes.body.success).toBe(true);
    expect(castRes.body.ballotCommitHash).toMatch(/^[0-9a-f]{64}$/);

    // Verify anonymous_ballots stores ZERO plaintext candidateId & ZERO voter/session linkage
    const ballots = await Database.getAnonymousBallots(electionId);
    expect(ballots).toHaveLength(1);
    const ballot: any = ballots[0];
    expect(ballot.candidateId).toBeUndefined();
    expect(ballot.anonymousVoterHash).toBeUndefined();
    expect(ballot.voterCommitmentHash).toBeUndefined();
    expect(ballot.userId).toBeUndefined();
    expect(ballot.deviceInfo).toBeUndefined();
    expect(ballot.faceVerificationId).toBeUndefined();
    expect(ballot.fallbackRequestId).toBeUndefined();
    expect(ballot.encryptedBallot).toMatch(/^v2:/);
    // Coarse 15-minute bucket check (minutes must be 00, 15, 30, or 45; seconds/ms must be 0)
    const bucketDate = new Date(ballot.submittedBucket);
    expect(bucketDate.getUTCMinutes() % 15).toBe(0);
    expect(bucketDate.getUTCSeconds()).toBe(0);
    expect(bucketDate.getUTCMilliseconds()).toBe(0);

    // Verify voter_participations stores ZERO candidateId, ZERO ballotId, ZERO verificationId
    const parts = await Database.getVoterParticipations(electionId);
    expect(parts).toHaveLength(1);
    const part: any = parts[0];
    expect(part.candidateId).toBeUndefined();
    expect(part.ballotId).toBeUndefined();
    expect(part.encryptedBallot).toBeUndefined();
    expect(part.faceVerificationId).toBeUndefined();
    expect(part.fallbackRequestId).toBeUndefined();

    // Verify dispatch_logs NEVER contain anonymous ballot.id or candidateId
    const dispatches = await Database.getDispatchLogs();
    const joinedDispatches = JSON.stringify(dispatches);
    expect(joinedDispatches).not.toContain(ballot.id);
    expect(joinedDispatches).not.toContain(candA.id);

    // Verify public GET /api/candidates & GET /api/candidates/:id/public hide live voteCount while Active
    const pubCands = await request(app).get(`/api/candidates?electionId=${electionId}`);
    expect(pubCands.status).toBe(200);
    for (const c of pubCands.body.candidates) {
      expect(c.voteCount).toBeUndefined();
    }

    const pubSingle = await request(app).get(`/api/candidates/${candA.id}/public`);
    expect(pubSingle.status).toBe(200);
    expect(pubSingle.body.candidate.voteCount).toBeUndefined();

    // Verify admin telemetry hides live per-candidate voteCount while Active
    const telemetryRes = await request(app)
      .get("/api/admin/votes/telemetry")
      .set("Authorization", `Bearer ${adminJwt}`);
    expect(telemetryRes.status).toBe(200);
    const elTally = telemetryRes.body.electionTallies.find(
      (e: any) => e.id === electionId,
    );
    expect(elTally.talliesSealed).toBe(true);
    expect(elTally.leadingCandidate).toBeNull();
    expect(elTally.candidates[0].voteCount).toBeNull();

    // Official tally MUST fail closed while Active
    const activeTallyRes = await request(app)
      .post(`/api/admin/elections/${electionId}/tally`)
      .set("Authorization", `Bearer ${adminJwt}`);
    expect(activeTallyRes.status).toBe(403);
    expect(activeTallyRes.body.error).toBe("ELECTION_STILL_ACTIVE");

    // Close election -> official cryptographic sealed tally succeeds & counts candA === 1
    election.status = "Closed";
    const allElections = Database.getElections().map((e) =>
      e.id === electionId ? { ...e, status: "Closed" as const } : e,
    );
    await Database.saveElections(allElections);
    const closedTallyRes = await request(app)
      .post(`/api/admin/elections/${electionId}/tally`)
      .set("Authorization", `Bearer ${adminJwt}`);
    expect(closedTallyRes.status).toBe(200);
    expect(closedTallyRes.body.tally.integrityVerified).toBe(true);
    expect(closedTallyRes.body.tally.totalValidBallots).toBe(1);
    expect(closedTallyRes.body.tally.countsByCandidate[candA.id]).toBe(1);
  });

  it("detects tampered ballot ciphertext, metadata, or prohibited fields via cryptographic integrity audit", async () => {
    const electionId = `elec_stc_tamper_${Date.now()}`;
    const { candA } = await seedElectionAndCandidates(electionId, "Active");

    const sealed = BallotBoxService.sealAnonymousBallot({
      electionId,
      candidateId: candA.id,
    });
    expect(BallotBoxService.verifyAndDecryptAnonymousBallot(sealed)).toEqual({
      valid: true,
      candidateId: candA.id,
    });

    // Tamper ciphertext byte -> HMAC & AEAD MUST fail
    const tamperedCipher = {
      ...sealed,
      encryptedBallot:
        sealed.encryptedBallot.slice(0, -2) +
        (sealed.encryptedBallot.endsWith("ff") ? "00" : "ff"),
    };
    expect(BallotBoxService.verifyAndDecryptAnonymousBallot(tamperedCipher).valid).toBe(
      false,
    );

    // Tamper submittedBucket -> full-field HMAC MUST fail
    const tamperedBucket = {
      ...sealed,
      submittedBucket: new Date(0).toISOString(),
    };
    expect(BallotBoxService.verifyAndDecryptAnonymousBallot(tamperedBucket).valid).toBe(
      false,
    );

    // Inject prohibited plaintext candidateId -> anonymity invariant MUST fail
    const injectedField = { ...sealed, candidateId: candA.id } as any;
    expect(BallotBoxService.verifyBallotEnvelopeIntegrity(injectedField).valid).toBe(
      false,
    );
  });

  it("prevents concurrent voting-token replay, wrong-election token reuse, and concurrent duplicate participation while allowing voting across distinct elections", async () => {
    const electionA = `elec_stc_race_a_${Date.now()}`;
    const electionB = `elec_stc_race_b_${Date.now()}`;
    const { candA: candA1 } = await seedElectionAndCandidates(electionA, "Active");
    const { candA: candB1 } = await seedElectionAndCandidates(electionB, "Active");

    const verA = await seedUsableFaceVerification(voterId, electionA);

    // 8x parallel Phase-1 calls -> AT MOST 1 succeeds, all others fail 409 or 403
    const phase1Calls = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(app)
          .post(`/api/elections/${electionA}/voting-token`)
          .set("Authorization", `Bearer ${voterJwt}`)
          .send({ faceVerificationId: verA }),
      ),
    );
    const phase1Success = phase1Calls.filter((r) => r.status === 200);
    expect(phase1Success).toHaveLength(1);
    const votingToken = phase1Success[0].body.votingToken;

    // Cross-election misuse MUST be rejected (403) without consuming the valid Election A token
    const wrongElectionRes = await request(app)
      .post("/api/ballots/cast")
      .send({
        electionId: electionB,
        votingToken,
        candidateId: candB1.id,
      });
    expect(wrongElectionRes.status).toBe(403);
    expect(wrongElectionRes.body.code).toBe("INVALID_OR_CONSUMED_VOTING_TOKEN");

    // 8x parallel Phase-2 cast calls with the same votingToken -> EXACTLY 1 ballot stored!
    const phase2Calls = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(app)
          .post("/api/ballots/cast")
          .send({
            electionId: electionA,
            votingToken,
            candidateId: candA1.id,
          }),
      ),
    );
    const phase2Success = phase2Calls.filter((r) => r.status === 200);
    expect(phase2Success).toHaveLength(1);
    expect((await Database.getAnonymousBallots(electionA)).length).toBe(1);
    expect((await Database.getVoterParticipations(electionA)).length).toBe(1);

    // Election-scoped duplicate prevention: an honest voter who voted in Election A
    // CAN still vote independently in Election B!
    const multiVoter = await seedUser({ id: `usr_stc_multi_${Date.now()}`, role: "Voter" });
    const multiJwt = Database.generateToken(multiVoter);

    const verMultiA = await seedUsableFaceVerification(multiVoter.id, electionA);
    const tokenMultiA = await request(app)
      .post(`/api/elections/${electionA}/voting-token`)
      .set("Authorization", `Bearer ${multiJwt}`)
      .send({ faceVerificationId: verMultiA });
    expect(tokenMultiA.status).toBe(200);
    const castMultiA = await request(app)
      .post("/api/ballots/cast")
      .send({
        electionId: electionA,
        votingToken: tokenMultiA.body.votingToken,
        candidateId: candA1.id,
      });
    expect(castMultiA.status).toBe(200);

    // Second attempt in Election A by same voter MUST be blocked (409 ALREADY_VOTED)
    const verMultiA2 = await seedUsableFaceVerification(multiVoter.id, electionA);
    const dupA = await request(app)
      .post(`/api/elections/${electionA}/voting-token`)
      .set("Authorization", `Bearer ${multiJwt}`)
      .send({ faceVerificationId: verMultiA2 });
    expect(dupA.status).toBe(409);
    expect(dupA.body.code).toBe("ALREADY_VOTED");

    // Voting in Election B by the exact same voter MUST succeed!
    const verB = await seedUsableFaceVerification(multiVoter.id, electionB);
    const tokenB = await request(app)
      .post(`/api/elections/${electionB}/voting-token`)
      .set("Authorization", `Bearer ${multiJwt}`)
      .send({ faceVerificationId: verB });
    expect(tokenB.status).toBe(200);

    const castB = await request(app)
      .post("/api/ballots/cast")
      .send({
        electionId: electionB,
        votingToken: tokenB.body.votingToken,
        candidateId: candB1.id,
      });
    expect(castB.status).toBe(200);
    expect((await Database.getAnonymousBallots(electionB)).length).toBe(1);
  });

  it("rolls back participation and issues zero voting tokens if biometric authorization expires or fails atomic consumption", async () => {
    const electionId = `elec_stc_rollback_${Date.now()}`;
    await seedElectionAndCandidates(electionId, "Active");

    // Create an already-expired verification record (cannot be consumed atomically)
    const expiredVerId = await seedUsableFaceVerification(
      voterId,
      electionId,
      -5_000,
    );

    const consumed = await FaceVerificationService.consumeAtomic(
      expiredVerId,
      voterId,
      electionId,
    );
    expect(consumed).toBeNull();

    // Direct call to issueUnlinkableVotingToken with expired auth MUST throw 403 and roll back participation
    await expect(
      BallotBoxService.issueUnlinkableVotingToken({
        userId: voterId,
        electionId,
        auth: { channel: "face", faceVerificationId: expiredVerId },
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: "AUTHORIZATION_EXPIRED_OR_CONSUMED",
    });

    expect((await Database.getVoterParticipations(electionId)).length).toBe(0);
    expect((await Database.getAnonymousBallots(electionId)).length).toBe(0);
  });
});
