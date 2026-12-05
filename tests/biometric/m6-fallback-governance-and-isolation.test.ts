import { describe, it, expect, beforeAll } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import { app } from "../../server.js";
import { Database, User } from "../../src/db/dbService.js";

/**
 * Milestone M6 Governance & Ballot-Secrecy Isolation Test Suite
 * Verifies dual-control separation of duties (Intake != Approver != Voter),
 * protected step-up approval, read-only Auditor enforcement, formal Appeals workflow,
 * single-use atomic fallback token consumption, and strict ballot-secrecy isolation.
 */
describe("M6 — Supervised Fallback Dual Control, Appeals & Ballot Secrecy Isolation", () => {
  const officerPass = "OfficerStepUp!2026#Safe";
  const approverPass = "ApproverStepUp!2026#Safe";
  const appealsPass = "AppealsOversight!2026#Safe";
  const electionId = "elec_m6_fallback";
  const candidateId = "cand_m6_choice";

  let voter: User;
  let intakeOfficer: User;
  let approvingOfficer: User;
  let auditor: User;
  let appealsAdmin: User;

  let voterToken: string;
  let intakeToken: string;
  let approverToken: string;
  let auditorToken: string;
  let appealsToken: string;

  beforeAll(async () => {
    const now = new Date().toISOString();

    voter = {
      id: "usr_m6_voter",
      fullName: "M6 Accessible Voter",
      username: "m6voter",
      nationalID: "M6NID001",
      email: "m6voter@test.votex.gov",
      mobile: "+9779807777771",
      passwordHash: bcrypt.hashSync("VoterPass!2026#Safe", 10),
      role: "Voter",
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      isProfileComplete: true,
      accountStatus: "Approved",
      tokenVersion: 0,
      createdAt: now,
    };

    intakeOfficer = {
      id: "usr_m6_intake",
      fullName: "M6 Intake Officer",
      username: "m6intake",
      nationalID: "M6INT001",
      email: "m6intake@test.votex.gov",
      mobile: "+9779807777772",
      passwordHash: bcrypt.hashSync(officerPass, 10),
      role: "Election Officer",
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      isProfileComplete: true,
      accountStatus: "Approved",
      tokenVersion: 0,
      createdAt: now,
    };

    approvingOfficer = {
      id: "usr_m6_approver",
      fullName: "M6 Approving Administrator",
      username: "m6approver",
      nationalID: "M6APP001",
      email: "m6approver@test.votex.gov",
      mobile: "+9779807777773",
      passwordHash: bcrypt.hashSync(approverPass, 10),
      role: "Administrator",
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      isProfileComplete: true,
      accountStatus: "Approved",
      tokenVersion: 0,
      createdAt: now,
    };

    auditor = {
      id: "usr_m6_auditor",
      fullName: "M6 Independent Auditor",
      username: "m6auditor",
      nationalID: "M6AUD001",
      email: "m6auditor@test.votex.gov",
      mobile: "+9779807777774",
      passwordHash: bcrypt.hashSync("AuditorPass!2026#Safe", 10),
      role: "Auditor",
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      isProfileComplete: true,
      accountStatus: "Approved",
      tokenVersion: 0,
      createdAt: now,
    };

    appealsAdmin = {
      id: "usr_m6_appeals",
      fullName: "M6 Super Admin Oversight",
      username: "m6appeals",
      nationalID: "M6SUP001",
      email: "m6appeals@test.votex.gov",
      mobile: "+9779807777775",
      passwordHash: bcrypt.hashSync(appealsPass, 10),
      role: "Super Administrator",
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      isProfileComplete: true,
      accountStatus: "Approved",
      tokenVersion: 0,
      createdAt: now,
    };

    for (const u of [voter, intakeOfficer, approvingOfficer, auditor, appealsAdmin]) {
      await Database.createUser(u);
    }

    voterToken = Database.generateToken(voter);
    intakeToken = Database.generateToken(intakeOfficer);
    approverToken = Database.generateToken(approvingOfficer);
    auditorToken = Database.generateToken(auditor);
    appealsToken = Database.generateToken(appealsAdmin);

    const elections = Database.getElections();
    elections.push({
      id: electionId,
      title: "M6 Supervised Fallback Election",
      description: "Active election testing dual-control fallback & ballot secrecy",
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

    const candidates = Database.getCandidates();
    candidates.push({
      id: candidateId,
      electionId,
      name: "M6 Candidate Alpha",
      party: "Independent",
      photoUrl: "",
      manifestoText: "Manifesto",
      status: "Approved",
      isVisible: true,
      voteCount: 0,
    });
    await Database.saveCandidates(candidates);
  });

  it("enforces dual-control separation of duties, read-only Auditor, step-up auth, single-use consumption, and ballot secrecy", async () => {
    // 1. Voter requests assisted fallback verification
    const reqRes = await request(app)
      .post("/api/face/fallback/request")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        electionId,
        reason: "accessibility",
        notes: "Unable to complete head-turn gestures due to mobility impairment.",
      });
    expect(reqRes.status).toBe(201);
    const requestId = reqRes.body.requestId;

    // 2. Auditor can read requests, but CANNOT perform intake or approval
    const audRead = await request(app)
      .get(`/api/admin/face/fallback?electionId=${electionId}`)
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(audRead.status).toBe(200);
    expect(audRead.body.requests.some((r: any) => r.id === requestId)).toBe(true);

    const audIntake = await request(app)
      .post(`/api/admin/face/fallback/${requestId}/intake`)
      .set("Authorization", `Bearer ${auditorToken}`)
      .send({ recommendApprove: true, notes: "Auditor attempting intake" });
    expect(audIntake.status).toBe(403);

    // 3. Intake Officer performs out-of-band review -> Pending Second Approval
    const intakeRes = await request(app)
      .post(`/api/admin/face/fallback/${requestId}/intake`)
      .set("Authorization", `Bearer ${intakeToken}`)
      .send({
        recommendApprove: true,
        notes: "Verified voter NID card and polling register in person at desk #3.",
      });
    expect(intakeRes.status).toBe(200);
    expect(intakeRes.body.request.status).toBe("Pending Second Approval");

    // 4. Same Intake Officer CANNOT self-approve (Separation of Duties!)
    const selfApproveRes = await request(app)
      .post(`/api/admin/face/fallback/${requestId}/approve`)
      .set("Authorization", `Bearer ${intakeToken}`)
      .send({
        approve: true,
        stepUpPassword: officerPass,
        notes: "Attempting single-officer self-approval.",
      });
    expect(selfApproveRes.status).toBe(403);
    expect(selfApproveRes.body.code).toBe("SEPARATION_OF_DUTIES_VIOLATION");

    // 5. Distinct Approving Officer with WRONG step-up password is rejected (401)
    const badStepUpRes = await request(app)
      .post(`/api/admin/face/fallback/${requestId}/approve`)
      .set("Authorization", `Bearer ${approverToken}`)
      .send({
        approve: true,
        stepUpPassword: "WrongPassword123!",
        notes: "Wrong password test.",
      });
    expect(badStepUpRes.status).toBe(401);
    expect(badStepUpRes.body.code).toBe("STEP_UP_AUTH_FAILED");

    // 6. Distinct Approving Officer with valid step-up password mints single-use token
    const approveRes = await request(app)
      .post(`/api/admin/face/fallback/${requestId}/approve`)
      .set("Authorization", `Bearer ${approverToken}`)
      .send({
        approve: true,
        stepUpPassword: approverPass,
        notes: "Confirmed dual-control checklist and approved one-time ballot pass.",
      });
    expect(approveRes.status).toBe(200);
    const fallbackToken = approveRes.body.fallbackToken as string;
    expect(fallbackToken).toMatch(/^fbk_[a-f0-9]{64}$/);

    // Verify plaintext token is NEVER stored in DB (only SHA-256 hash)
    const storedFallback = await Database.getFallbackRequestById(requestId);
    expect(storedFallback.tokenHash).toBeDefined();
    expect(storedFallback.tokenHash).not.toBe(fallbackToken);
    expect(JSON.stringify(storedFallback)).not.toContain(fallbackToken);

    // 7. Voter casts ballot using supervised fallback token -> succeeds once
    const voteRes = await request(app)
      .post("/api/vote")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        electionId,
        candidateId,
        fallbackToken,
      });
    expect(voteRes.status).toBe(200);
    expect(voteRes.body.success).toBe(true);

    // Ballot secrecy invariant (Correction #15): receipt & stored Vote contain ZERO biometric or fallback linkage
    expect(voteRes.body.receipt.candidateId).toBeUndefined();
    expect(voteRes.body.receipt.fallbackToken).toBeUndefined();
    expect(voteRes.body.receipt.faceVerificationId).toBeUndefined();

    const storedBallots = await Database.getAnonymousBallots(electionId);
    expect(storedBallots.length).toBeGreaterThanOrEqual(1);
    const storedBallot: any = storedBallots.find(
      (b) => b.ballotCommitHash === voteRes.body.receipt.ballotCommitHash,
    );
    expect(storedBallot).toBeDefined();
    expect(storedBallot.candidateId).toBeUndefined();
    expect(storedBallot.anonymousVoterHash).toBeUndefined();
    expect(storedBallot.userId).toBeUndefined();
    expect(storedBallot.faceVerificationId).toBeUndefined();
    expect(storedBallot.fallbackToken).toBeUndefined();
    expect(storedBallot.fallbackRequestId).toBeUndefined();
    expect(storedBallot.verificationMethod).toBeUndefined();
    expect(storedBallot.similarityScore).toBeUndefined();
    expect(storedBallot.faceTemplate).toBeUndefined();

    // No reverse linkage: fallback record is Consumed and stores ZERO voteId or candidateId
    const consumedFallback = await Database.getFallbackRequestById(requestId);
    expect(consumedFallback.status).toBe("Consumed");
    expect(consumedFallback.consumedAt).toBeTruthy();
    expect(consumedFallback.voteId).toBeUndefined();
    expect(consumedFallback.candidateId).toBeUndefined();

    // 8. Replaying the consumed fallback token fails closed immediately (403)
    const replayRes = await request(app)
      .post("/api/vote")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        electionId,
        candidateId,
        fallbackToken,
      });
    expect(replayRes.status).toBe(403);
    expect(replayRes.body.code).toBe("ERR_INVALID_FALLBACK_TOKEN");
  });

  it("supports formal appeal workflow routed strictly to an independent oversight officer", async () => {
    const reqRes = await request(app)
      .post("/api/face/fallback/request")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        electionId,
        reason: "inconclusive_biometric",
        notes: "Repeated blurry captures on older camera.",
      });
    const reqId = reqRes.body.requestId;

    // Intake Officer denies request
    const denyRes = await request(app)
      .post(`/api/admin/face/fallback/${reqId}/intake`)
      .set("Authorization", `Bearer ${intakeToken}`)
      .send({ recommendApprove: false, notes: "Secondary ID photo unclear during intake." });
    expect(denyRes.status).toBe(200);
    expect(denyRes.body.request.status).toBe("Denied");

    // Voter submits formal appeal
    const appealRes = await request(app)
      .post(`/api/face/fallback/${reqId}/appeal`)
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        appealReason: "Brought original passport and citizenship certificate to oversight desk.",
      });
    expect(appealRes.status).toBe(200);
    expect(appealRes.body.request.status).toBe("Appeal Pending");

    // Original denying intake officer CANNOT decide the appeal (role / separation of duties)
    const conflictedAppeal = await request(app)
      .post(`/api/admin/face/fallback/${reqId}/appeal-decision`)
      .set("Authorization", `Bearer ${intakeToken}`)
      .send({
        approve: true,
        stepUpPassword: officerPass,
        decisionNotes: "Conflicted officer trying to decide own denial.",
      });
    expect(conflictedAppeal.status).toBe(403);

    // Independent Super Administrator approves appeal with step-up auth
    const oversightApprove = await request(app)
      .post(`/api/admin/face/fallback/${reqId}/appeal-decision`)
      .set("Authorization", `Bearer ${appealsToken}`)
      .send({
        approve: true,
        stepUpPassword: appealsPass,
        decisionNotes: "Original passport verified by independent oversight committee.",
      });
    expect(oversightApprove.status).toBe(200);
    expect(oversightApprove.body.request.status).toBe("Appeal Approved");
    expect(oversightApprove.body.fallbackToken).toMatch(/^fbk_[a-f0-9]{64}$/);
  });
});
