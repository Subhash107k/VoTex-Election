# CHANGELOG

All notable changes to this project are documented in this file.

## [2.0.0] - 2026-11-28

### Security
- Removed hardcoded MongoDB Atlas credentials from `scripts/seedMongoAtlas.ts` and blocked seed script execution in production (`NODE_ENV=production`).
- Removed authentication backdoors (`x-votex-dev-bypass`, `x-votex-dev-user`, plaintext password fallback, weak seed password bypass, and username-as-password bypass) across `server.ts`, `controllers/auth.controller.ts`, and `src/services/apiClient.ts`.
- Added fail-fast 32+ character cryptographic secret enforcement in production for `JWT_SECRET`, `JWT_REFRESH_SECRET`, `BALLOT_ENCRYPTION_SECRET`, `VOTE_HMAC_SECRET`, and `BACKUP_ENCRYPTION_SECRET`; pinned JWT verification to `HS256` with distinct access/refresh token secrets and token-type rejection.
- Enforced `POST /api/auth/admin-login` server-side admin role allowlist, fixed RBAC role escalation in `/api/admin/team`, and enforced `isSuspended` checks on active tokens.
- Authenticated `/api/image-proxy` with DNS private/loopback/metadata IP blocking, redirect prevention, 5 MB limit, raster MIME allowlist, and `Content-Security-Policy: sandbox`.
- Removed unauthenticated `/api/system/dispatches/public` and `/api/admin/seed-demo` endpoints; scrubbed secrets (`passwordHash`, `faceTemplate`, `fingerprintHash`, `smtpPass`, `twilioToken`, `unsubscribeToken`) from API responses and public candidate endpoints.
- Fixed HTML injection / XSS vulnerabilities in `src/components/dashboard/DocumentViewerModal.tsx`, `src/services/emailTemplates.ts`, and newsletter unsubscribe HTML.
- Authenticated Socket.IO connections with JWT verification and strict CORS allowlisting.

### Ballot Integrity & Persistence
- Upgraded ballot encryption in `POST /api/vote` to authenticated `AES-256-GCM` with HKDF-derived keys, bound ballot digests and HMAC-SHA256 signatures to the encrypted ballot, keyed anonymous voter hashes with `VOTE_HMAC_SECRET`, and removed plaintext `candidateId` from receipts, local storage, Socket.IO broadcasts, and admin vote telemetry rows.
- Fixed MongoDB persistence gaps (`saveOTPs`, `saveNotifications`, `saveConfig`) and in-memory write synchronization (`insertOne`, `updateUser`); converted `citizenshipNumber` and `nidNumber` unique indexes to partial unique indexes; fixed `runIntegrityAuditAndValidate()` to perform real uniqueness and cryptographic signature checks.
- Blocked `POST /api/vote` for suspended or non-voting roles and enforced server-side verification (`isVerified === true`, `isApproved === true`) across all voters.

### Biometric & Face Verification Hardening
- Replaced permissive stubs in `services/security.service.ts`, `services/fraudDetection.service.ts`, and `middleware/biometricConsent.middleware.ts` with real fail-closed rate limiting, failure-burst detection, and explicit consent enforcement.
- Blocked `GET /api/face/template` biometric export (`403`), locked verified templates against self-overwrite, enforced session ownership checks on liveness/report endpoints (fixing IDOR), removed client-supplied threshold overrides in `middleware/verifyFace.ts`, and evicted cache entries when verifications are consumed.
- Removed static-photo liveness bypass (`stableFramesRef >= 4`) in `src/pages/FaceVerification.tsx`, rejected multi-face frames in `src/services/tensorflow.ts`, and removed blank-frame/dummy-embedding fabrication in `src/components/dashboard/BiometricScanner.tsx`.

### Frontend, Performance & Tooling
- Fixed Tailwind v4 `@layer base` cascade override in `src/index.css` and `.high-contrast` dark variant targeting.
- Fixed `SessionManager` inactivity warning loop & `mousemove` render storm, `RegisterPage` CAPTCHA deadlock, `App.tsx` loading/logout cleanup, `electionService.ts` silent mock-vote fallbacks, `ProfileAvatarUploader` missing file input & camera stream leak, `VoterDashboardHeader` mobile drawer, `PublicNavbar` tablet visibility, and `Modal`/`Toast` z-index & ARIA semantics.
- Purged ~405 MB of duplicate/unused model files (`src/model/` and unused `public/models/` subdirectories), generated valid PNG PWA icons, hardened `Dockerfile` with multi-stage non-root builds, added Vitest + Supertest automated security/unit test suites, and added GitHub Actions CI.

## [0.1.0] - 2026-08-03

- Initial VoTex application and documentation scaffolding.
