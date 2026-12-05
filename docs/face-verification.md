# VoTex Biometric Face Verification Architecture (v2.0)

> **Security Summary:** VoTex implements a server-authoritative, 6-zone biometric verification architecture with AES-256-GCM KMS envelope encryption, SHA-256 pinned model artifacts, randomized non-blink-only server challenges, frame sanitization, strict ballot-secrecy isolation, and dual-control supervised fallback verification. Browser inference is strictly a UX capture-guidance layer and is **never trusted as authoritative security evidence** in High-Assurance Mode.

---

## 1. Six-Zone Trust Boundary

```mermaid
flowchart LR
  Z1["Zone 1: Voter Browser (UNTRUSTED)<br/>Camera UX, tracking, blur/exposure guidance"]
  Z2["Zone 2: VoTex API Server<br/>Auth, challenge HMAC, frame sanitizer, DB CAS"]
  Z3["Zone 3: Biometric / PAD Provider<br/>mTLS + HMAC RPC (ISO/IEC 30107-3 PAD + embedding)"]
  Z4["Zone 4: KMS / HSM<br/>Wrap/unwrap per-template AES-256 DEKs"]
  Z5["Zone 5: Biometric Vault & DB<br/>Encrypted envelopes + ephemeral sessions"]
  Z6["Zone 6: Ballot & Election Engine<br/>Encrypted votes, zero biometric linkage"]

  Z1 -- "Sanitized JPEG/WebP frames + challengeId" --> Z2
  Z2 -- "mTLS + HMAC frame bundle" --> Z3
  Z2 -- "Wrap / Unwrap DEK" --> Z4
  Z2 -- "Ciphertext envelopes + atomic CAS" --> Z5
  Z2 -- "Boolean eligibility gate ONLY" --> Z6
```

### Explicit Untrusted-Input Contract
Zone 2 (`server.ts`, `controllers/faceVerification.controller.ts`, `services/pad.service.ts`, `services/faceVerification.service.ts`, `middleware/verifyFace.ts`) treats **all** of the following client inputs as **untrusted**:
- Browser-computed face embeddings or similarity percentages (`CLIENT_EMBEDDING_NOT_ACCEPTED` in High-Assurance Mode)
- Client-reported liveness scores, blink counts, or JavaScript signatures
- Camera labels / `MediaDeviceInfo.label` strings (trivially spoofable by virtual cameras)
- Client timestamps or client-supplied threshold overrides
- Unsanitized image bytes (decoded, re-encoded, EXIF-stripped, and dimension/size checked server-side via `sharp` in `services/frameSanitizer.service.ts`)

---

## 2. End-to-End Verification & Voting Flow

```mermaid
flowchart TD
  A["Voter opens Face Verification"] --> B["POST /api/face/start"]
  B --> C["POST /api/face/challenge (256-bit nonce + HMAC + 2-3 randomized actions)"]
  C --> D["Browser tracking & capture quality UX<br/>(single face, IoU tracking, Laplacian blur, exposure, head pose)"]
  D --> E["POST /api/face/challenge/verify (sanitized frame bundle)"]
  E --> F["Server checks: nonce, expiry, min wall-clock time,<br/>frozen/replayed frames, Zone 3 PAD model"]
  F --> G{"PAD Verdict"}
  G -->|PRESENTATION_ATTACK_SUSPECTED| H["Reject + Audit Log"]
  G -->|INCONCLUSIVE| I["Retry or Request Supervised Fallback"]
  G -->|LIVE_CONFIRMED| J["POST /api/face/match<br/>Server-side 1:1 matching against KMS-unwrapped Vault template"]
  J --> K{"Match <= Calibrated Threshold<br/>& Model Version Matches?"}
  K -->|Yes| L["Session marked verified (single-use, election-bound)"]
  K -->|No| I
  L --> M["POST /api/vote -> Atomic CAS consumption<br/>ZERO link written to votes/receipts"]
```

---

## 3. Core Subsystems & Files

| Subsystem | Files | Key Controls |
|---|---|---|
| **Biometric Sanitizer & Identity Lock** | `utils/biometricSanitizer.ts`, `controllers/auth.controller.ts`, `server.ts` | Strips `faceTemplate`, `liveDescriptor`, `faceEmbedding`, `biometricTemplate` from all public/profile/session APIs; locks biometric re-enrollment after a voter has cast a ballot (`BIOMETRIC_LOCKED_AFTER_VOTE`). |
| **Biometric Vault & KMS** | `services/biometricVault.service.ts`, `services/kms.service.ts`, `scripts/migrateBiometricTemplates.ts`, `scripts/rotateBiometricKeys.ts` | Unique 256-bit CSPRNG DEK + unique 96-bit CSPRNG IV per ciphertext; AES-256-GCM with AAD `${userId}\|${templateId}\|${modelVersion}\|${keyVersion}\|v1`; buffer zeroization; zero-downtime key rotation; production fail-closed without KMS. |
| **Model Registry & Calibration** | `config/modelRegistry.json`, `config/biometricCalibration.json`, `services/modelRegistry.service.ts`, `services/embeddingAggregator.ts` | Startup SHA-256 checksum & byte-length verification of all 10 bundled model files; explicit license provenance (`face-api` MIT / dlib ResNet-34 CC0; InsightFace `buffalo_l` prohibited); `uncalibrated_hypothesis` threshold discipline; `best_frame` / `quality_weighted` / `robust_multi_frame` aggregation; model-version mismatch fail-closed (`MODEL_VERSION_MISMATCH_REENROLL_REQUIRED`). |
| **Server Challenge, Sanitizer & PAD** | `services/pad.service.ts`, `services/frameSanitizer.service.ts`, `services/biometricProvider.service.ts` | 256-bit CSPRNG nonces, HMAC binding, superseding old challenges, server wall-clock minimum floor, atomic consumption, strict MIME/magic-byte/`sharp` EXIF stripping (`<=512KB`/frame, `<=3MB`/bundle), frozen-frame & cross-session bundle-hash replay blocking, tri-state PAD verdicts (`LIVE_CONFIRMED`, `INCONCLUSIVE`, `PRESENTATION_ATTACK_SUSPECTED`). |
| **Browser Tracking & Quality UX** | `src/services/faceQuality.ts`, `src/pages/FaceVerification.tsx`, `src/components/dashboard/BiometricScanner.tsx`, `src/services/tensorflow.ts` | Local pinned models only (no remote TFHub CDN), `FaceBoxTracker` (IoU + EMA smoothing + swap reset), 2D discrete Laplacian blur variance, exposure/clipping checks, head yaw/pitch/roll estimation, strict single-face enforcement (`predictions.length === 1`), WebGPU probe, leak-free camera & event listener teardown. |
| **Supervised Dual-Control Fallback & Appeals** | `services/fallbackVerification.service.ts`, `routes/fallbackVerification.routes.ts`, `middleware/verifyFace.ts` | Separation of duties (`Intake Officer != Approving Officer != Voter`), read-only `Auditor` role enforcement, step-up bcrypt password re-authentication for approval, 256-bit single-use token stored ONLY as SHA-256 hash (`15 min` TTL), atomic CAS consumption at vote time, independent Appeal oversight workflow. |
| **Offline Ethical Evaluation Harness** | `scripts/evaluateBiometrics.ts`, `docs/biometric-evaluation-protocol.md` | Strict identity-disjoint `train`/`validation`/`test` enforcement, empirical comparison of all 3 aggregation strategies, subject-clustered bootstrap 95% CIs, ROC/DET/EER, ISO/IEC 30107-3 APCER/BPCER/ACER, FTA, latency percentiles, condition slices, and offline demographic parity auditing. |

---

## 4. API Reference

### Voter Biometric Endpoints (`/api/face`)
- `POST /api/face/start` — Creates an election-bound session (`verificationId`).
- `POST /api/face/challenge` — Issues a signed, short-lived randomized challenge (supersedes prior active challenge).
- `POST /api/face/challenge/verify` — Sanitizes submitted frames, enforces timing/replay/frozen-frame checks, calls Zone 3 PAD provider, and atomically consumes the challenge.
- `POST /api/face/verify` — Validates server-side liveness/PAD state for an active session (never auto-creates missing sessions).
- `POST /api/face/match` — Performs authoritative server-side 1:1 matching against the voter's KMS-unwrapped Vault template using server-controlled thresholds.
- `GET /api/face/status?electionId=...` — Returns sanitized verification status (never returns templates or embeddings).
- `GET /api/face/template` — Always `403 BIOMETRIC_EXPORT_FORBIDDEN`.
- `PUT /api/face/template` — Cooldown-protected and vault-locked after verification or vote casting.

### Supervised Fallback & Appeals (`/api/face/fallback` & `/api/admin/face/fallback`)
- `POST /api/face/fallback/request` — Voter initiates assisted verification when biometric capture fails or is inaccessible.
- `GET /api/face/fallback/status` — Voter checks status (never leaks raw tokens).
- `POST /api/face/fallback/:id/appeal` — Voter appeals a denied fallback request.
- `POST /api/admin/face/fallback/:id/intake` — Officer A records physical ID/out-of-band check (`Super Admin` / `Election Officer`).
- `POST /api/admin/face/fallback/:id/approve` — Distinct Officer B approves with step-up password re-auth and receives the one-time token to hand to the voter.
- `POST /api/admin/face/fallback/:id/deny` — Officer denies with documented reason.
- `POST /api/admin/face/fallback/:id/appeal/decision` — Independent Oversight Officer C (distinct from Intake and Approver) adjudicates an appeal.
- `GET /api/admin/face/fallback` — Read-only oversight listing (accessible to `Auditor`, `Election Officer`, `Super Admin`).

---

## 5. Documented PAD Attack Limitations

Even with an external ISO/IEC 30107-3 PAD model in Zone 3, **webcam RGB PAD cannot provide 100% immunity** against:
1. **High-resolution hyper-realistic 3D silicone masks** without infrared/depth sensors.
2. **Real-time kernel-level virtual camera injection with live neural face-reenactment / deepfakes** capable of responding to interactive head-pose prompts in sub-second latency.
3. **Coercion or shoulder-assisted live impersonation** (a lookalike twin or coerced voter present in front of the camera).

**Required Election Mitigations:** High-assurance elections MUST combine biometric PAD with cryptographic voter credentials (e.g., FIDO2/WebAuthn hardware tokens or government eID signatures), dual-control supervised fallback verification, anomaly monitoring, and post-election risk-limiting audits.

---

## 6. Ballot Secrecy Invariant

Biometric verification and ballot casting are **cryptographically and relationally decoupled**:
- `votes` documents store ONLY the encrypted ballot payload, election ID, keyed voter commitment hash (for duplicate-vote prevention), and ballot integrity HMAC — **never** `faceVerificationId`, `fallbackRequestId`, `templateId`, similarity scores, or PAD verdicts.
- `face_verifications` and `fallback_requests` mark `usedForVoting: true` / `status: "consumed"` with `consumedAt` and `electionId` ONLY — **never** `voteId`, `candidateId`, or `receiptHash`.
- Socket.IO `vote_cast` broadcasts aggregate election turnout only.

---

## 7. Operational Commands

```bash
# Verify pinned SHA-256 digests of all local model files
npm run biometric:verify-models

# Migrate legacy plaintext faceTemplate records into AES-256-GCM Vault
npm run biometric:migrate

# Zero-downtime KMS key rotation for all Vault envelopes
npm run biometric:rotate-keys

# Run offline evaluation harness self-test (statistical/protocol check ONLY)
npm run eval:biometrics -- --self-test

# Run offline evaluation on an authorized real dataset manifest
npm run eval:biometrics -- --manifest /path/to/authorized-manifest.json --bootstrap 1000 --out-json report.json --out-md report.md
```
