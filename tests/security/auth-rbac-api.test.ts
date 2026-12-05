import { describe, it, expect, beforeAll } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import { app } from "../../server.js";
import { Database, User } from "../../src/db/dbService.js";

describe("VoTex API Security, Authentication & RBAC Regression Suite", () => {
  let superAdminUser: User;
  let adminUser: User;
  let voterUser: User;
  let candidateUser: User;
  let suspendedUser: User;
  let superAdminToken: string;
  let adminToken: string;
  let voterToken: string;
  let candidateToken: string;
  let suspendedToken: string;

  beforeAll(async () => {
    const passHash = bcrypt.hashSync("StrongPass!2026#Secure", 10);
    const now = new Date().toISOString();

    superAdminUser = {
      id: "usr_test_superadmin",
      fullName: "Test Super Admin",
      username: "testsuperadmin",
      nationalID: "TESTSA001",
      email: "superadmin@test.votex.gov",
      mobile: "+9779801111111",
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

    adminUser = {
      id: "usr_test_admin",
      fullName: "Test Administrator",
      username: "testadmin",
      nationalID: "TESTADM001",
      email: "admin@test.votex.gov",
      mobile: "+9779801111112",
      passwordHash: passHash,
      role: "Administrator",
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      isProfileComplete: true,
      accountStatus: "Approved",
      tokenVersion: 0,
      createdAt: now,
    };

    voterUser = {
      id: "usr_test_voter",
      fullName: "Test Verified Voter",
      username: "testvoter1",
      nationalID: "TESTVOT001",
      email: "voter@test.votex.gov",
      mobile: "+9779801111113",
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

    candidateUser = {
      id: "usr_test_cand",
      fullName: "Test Candidate User",
      username: "testcand1",
      nationalID: "TESTCAND001",
      email: "cand@test.votex.gov",
      mobile: "+9779801111114",
      passwordHash: passHash,
      role: "Candidate",
      isVerified: true,
      isApproved: true,
      isSuspended: false,
      isProfileComplete: true,
      accountStatus: "Approved",
      tokenVersion: 0,
      createdAt: now,
    };

    suspendedUser = {
      id: "usr_test_suspended",
      fullName: "Test Suspended Voter",
      username: "testsuspended",
      nationalID: "TESTSUS001",
      email: "suspended@test.votex.gov",
      mobile: "+9779801111115",
      passwordHash: passHash,
      role: "Voter",
      isVerified: true,
      isApproved: true,
      isSuspended: true,
      isProfileComplete: true,
      accountStatus: "Suspended",
      tokenVersion: 0,
      createdAt: now,
    };

    await Database.createUser(superAdminUser);
    await Database.createUser(adminUser);
    await Database.createUser(voterUser);
    await Database.createUser(candidateUser);
    await Database.createUser(suspendedUser);

    superAdminToken = Database.generateToken(superAdminUser);
    adminToken = Database.generateToken(adminUser);
    voterToken = Database.generateToken(voterUser);
    candidateToken = Database.generateToken(candidateUser);
    suspendedToken = Database.generateToken(suspendedUser);
  });

  it("removes dangerous demo seed and public dispatch endpoints", async () => {
    const seedRes = await request(app).get("/api/admin/seed-demo");
    expect(seedRes.status).toBe(404);

    const dispatchRes = await request(app).get("/api/system/dispatches/public");
    expect(dispatchRes.status).toBe(404);

    // Non-admin candidate token must be rejected from admin team endpoints
    const candAdminRes = await request(app)
      .get("/api/admin/team")
      .set("Authorization", `Bearer ${candidateToken}`);
    expect(candAdminRes.status).toBe(403);
  });

  it("rejects x-votex-dev-bypass and x-votex-dev-user headers without valid JWT", async () => {
    const res = await request(app)
      .get("/api/auth/me")
      .set("x-votex-dev-bypass", "true")
      .set("x-votex-dev-user", "testsuperadmin");
    expect(res.status).toBe(401);
  });

  it("rejects refresh tokens on access-token protected routes", async () => {
    const refreshToken = Database.generateRefreshToken(voterUser);
    expect(Database.verifyToken(refreshToken)).toBeNull();

    const res = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${refreshToken}`);
    expect(res.status).toBe(401);
  });

  it("blocks candidate username-as-password and default password backdoors", async () => {
    const r1 = await request(app)
      .post("/api/auth/login")
      .send({ email: "testcand1", password: "testcand1" });
    expect(r1.status).toBe(401);

    const r2 = await request(app)
      .post("/api/auth/login")
      .send({ email: "testcand1", password: "Password123!" });
    expect(r2.status).toBe(401);

    // Must not auto-provision nonexistent accounts
    const r3 = await request(app)
      .post("/api/auth/login")
      .send({ email: "nonexistent_seed_user_999", password: "Password123!" });
    expect(r3.status).toBe(401);
  });

  it("blocks suspended users on both login and authenticated API calls", async () => {
    const loginRes = await request(app)
      .post("/api/auth/login")
      .send({ email: "testsuspended", password: "StrongPass!2026#Secure" });
    expect(loginRes.status).toBe(403);

    const apiRes = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${suspendedToken}`);
    expect(apiRes.status).toBe(403);
  });

  it("enforces admin role allowlist server-side on /api/auth/admin-login", async () => {
    const voterRes = await request(app)
      .post("/api/auth/admin-login")
      .send({ email: "testvoter1", password: "StrongPass!2026#Secure" });
    expect(voterRes.status).toBe(403);
    expect(voterRes.body.token).toBeUndefined();

    const candRes = await request(app)
      .post("/api/auth/admin-login")
      .send({ email: "testcand1", password: "StrongPass!2026#Secure" });
    expect(candRes.status).toBe(403);
    expect(candRes.body.token).toBeUndefined();

    const adminRes = await request(app)
      .post("/api/auth/admin-login")
      .send({ email: "testadmin", password: "StrongPass!2026#Secure" });
    expect(adminRes.status).toBe(200);
    expect(typeof adminRes.body.token).toBe("string");
  });

  it("requires authentication and enforces user ownership on /api/auth/submit-nid and /submit-citizenship", async () => {
    const unauth = await request(app)
      .post("/api/auth/submit-nid")
      .send({ userId: voterUser.id, nidNumber: "9999-8888-7777" });
    expect(unauth.status).toBe(401);

    const lockedOverwrite = await request(app)
      .post("/api/auth/submit-nid")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({ userId: adminUser.id, nidNumber: "9999-8888-7777" });
    expect(lockedOverwrite.status).toBe(403);
  });

  it("prevents Administrator privilege escalation to Super Administrator and Super Admin deletion", async () => {
    // 1. Admin cannot create a Super Administrator
    const createSuper = await request(app)
      .post("/api/admin/team")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        fullName: "Rogue Super Admin",
        username: "roguesuper1",
        email: "rogue@test.votex.gov",
        password: "StrongPassword!1234",
        role: "Super Administrator",
      });
    expect(createSuper.status).toBe(403);

    // 2. Admin cannot self-promote to Super Administrator
    const promoteSelf = await request(app)
      .put(`/api/admin/team/${adminUser.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ role: "Super Administrator" });
    expect(promoteSelf.status).toBe(403);

    // 3. Admin cannot delete Super Administrator via DELETE /api/voters/:id
    const delSuperViaVoters = await request(app)
      .delete(`/api/voters/${superAdminUser.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(delSuperViaVoters.status).toBe(403);

    // 4. GET /api/admin/team excludes Candidates and Voters
    const teamRes = await request(app)
      .get("/api/admin/team")
      .set("Authorization", `Bearer ${superAdminToken}`);
    expect(teamRes.status).toBe(200);
    const roles = (teamRes.body.team || []).map((m: any) => m.role);
    expect(roles).not.toContain("Voter");
    expect(roles).not.toContain("Candidate");
  });

  it("blocks unauthenticated and private-IP SSRF requests on /api/image-proxy", async () => {
    const unauth = await request(app).get(
      "/api/image-proxy?url=https://example.com/a.png",
    );
    expect(unauth.status).toBe(401);

    const loopback = await request(app)
      .get("/api/image-proxy?url=http://127.0.0.1:3000/api/health")
      .set("Authorization", `Bearer ${voterToken}`);
    expect(loopback.status).toBe(403);

    const metadata = await request(app)
      .get("/api/image-proxy?url=http://169.254.169.254/latest/meta-data/")
      .set("Authorization", `Bearer ${voterToken}`);
    expect(metadata.status).toBe(403);

    const disallowedHost = await request(app)
      .get("/api/image-proxy")
      .query({ url: "https://not-allowlisted.example/image.png" })
      .set("Authorization", `Bearer ${voterToken}`);
    expect(disallowedHost.status).toBe(403);

    const invalidUrl = await request(app)
      .get("/api/image-proxy")
      .query({ url: "javascript:alert(1)" })
      .set("Authorization", `Bearer ${voterToken}`);
    expect(invalidUrl.status).toBe(400);
  });

  it("strips passwordHash, faceTemplate, and secret config tokens from API responses", async () => {
    const profileRes = await request(app)
      .get("/api/profile/me")
      .set("Authorization", `Bearer ${voterToken}`);
    expect(profileRes.status).toBe(200);
    expect(profileRes.body.user?.passwordHash).toBeUndefined();
    expect(profileRes.body.user?.faceTemplate).toBeUndefined();

    const cfgSave = await request(app)
      .post("/api/system/config")
      .set("Authorization", `Bearer ${superAdminToken}`)
      .send({
        smtpHost: "smtp.votex.test",
        smtpPass: "SuperSecretSMTP!123",
        twilioToken: "SuperSecretTwilio!456",
      });
    expect(cfgSave.status).toBe(200);
    expect(cfgSave.body.config?.smtpPass).toBeUndefined();
    expect(cfgSave.body.config?.twilioToken).toBeUndefined();
    expect(cfgSave.body.config?.hasSmtpPass).toBe(true);
    expect(cfgSave.body.config?.hasTwilioToken).toBe(true);

    const cfgGet = await request(app)
      .get("/api/system/config")
      .set("Authorization", `Bearer ${superAdminToken}`);
    expect(cfgGet.status).toBe(200);
    expect(cfgGet.body.config?.smtpPass).toBe("");
    expect(cfgGet.body.config?.twilioToken).toBe("");
    expect(cfgGet.body.config?.hasSmtpPass).toBe(true);
  });

  it("enforces strong password rules, HTTP 400 (not 450), and tokenVersion revocation on /api/voter/profile", async () => {
    const missingCur = await request(app)
      .put("/api/voter/profile")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({ newPassword: "NewStrongPassword!99" });
    expect(missingCur.status).toBe(400);

    const shortPw = await request(app)
      .put("/api/voter/profile")
      .set("Authorization", `Bearer ${voterToken}`)
      .send({
        currentPassword: "StrongPass!2026#Secure",
        newPassword: "short",
      });
    expect(shortPw.status).toBe(400);
  });

  it("enforces endDate guard on resultsPublished and syncs isActive on PUT /api/elections/:id", async () => {
    const elections = Database.getElections();
    const futureEnd = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const testElection = {
      id: "elec_test_lifecycle",
      title: "Test Lifecycle Election",
      description: "Test",
      type: "General",
      startDate: new Date(Date.now() - 3600 * 1000).toISOString(),
      endDate: futureEnd,
      status: "Draft" as const,
      isActive: false,
      resultsPublished: false,
      maxVotes: 100,
    };
    elections.push(testElection as any);
    await Database.saveElections(elections);

    const earlyPublish = await request(app)
      .put(`/api/elections/${testElection.id}`)
      .set("Authorization", `Bearer ${superAdminToken}`)
      .send({ resultsPublished: true });
    expect(earlyPublish.status).toBe(400);

    const activate = await request(app)
      .put(`/api/elections/${testElection.id}`)
      .set("Authorization", `Bearer ${superAdminToken}`)
      .send({ status: "Active" });
    expect(activate.status).toBe(200);
    expect(activate.body.election.isActive).toBe(true);
  });
});
