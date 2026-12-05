# VoTex Biometric Evaluation, Calibration & Fairness Governance Protocol

> **Core Engineering Principle:** No biometric accuracy figure (`FAR`, `FRR`, `EER`, `APCER`, `BPCER`, or `FTA`) may be published, marketed, or used to set production thresholds unless it is backed by a reproducible offline evaluation run over **ethically sourced, license-verified, identity-disjoint real biometric data** using [`scripts/evaluateBiometrics.ts`](../scripts/evaluateBiometrics.ts).

---

## 1. Separation of Synthetic Testing vs. Real Biometric Evaluation

| Category | Purpose | Permitted Claims | Prohibited Claims |
|---|---|---|---|
| **Unit & Protocol Tests** (`tests/biometric/m1..m7*.test.ts`, `--self-test`) | Verify cryptography, replay prevention, DB atomicity, schema validation, and statistical harness math | "Protocol, cryptographic, and statistical pipeline verified" | **Never** cite as real-world FAR/FRR/APCER/BPCER or production accuracy |
| **Offline Authorized Biometric Evaluation** (`scripts/evaluateBiometrics.ts --manifest <authorized.json>`) | Measure real model performance, select embedding aggregation strategy, calibrate thresholds, audit demographic parity | Reproducible metrics scoped strictly to `datasetId`, `modelVersion`, `modelSha256`, and capture conditions with 95% CIs | **Never** extrapolate across unmeasured demographics, sensors, or attack types |

---

## 2. Ethical Dataset Sourcing & Legal Requirements

Before collecting or ingesting any evaluation dataset:

1. **Informed Consent & IRB / DPIA Approval:** Every evaluation manifest MUST record `datasetId`, `datasetLicense`, and `datasetApprovalRef` (written Data Protection Impact Assessment or institutional approval reference).
2. **Prohibited Sources:**
   - Unconsented web-scraped face datasets (e.g., MS-Celeb-1M, MegaFace, scraped social-media corpora).
   - Real voter biometric records from live elections without explicit opt-in research consent and legal authorization.
   - Non-commercial-only model weights (such as InsightFace `buffalo_l`, explicitly marked `prohibited_for_production_deployment` in [`config/modelRegistry.json`](../config/modelRegistry.json)).
3. **Authorized Public Research Benchmarks (Subject to Individual License Compliance):**
   - **1:1 Face Verification (Cross-Pose / Cross-Age / Demographic Balance):**
     - *RFW (Racial Faces in-the-Wild)* / *BUPT-BalancedFace* (subject to research-only license terms — calibration/audit only, never redistributed).
     - *NIST FRTE/FRVT* public reports for reference algorithm behavior.
     - *LFW / CFP-FP / AgeDB-30* for cross-pose and cross-age stress benchmarks (strictly noting their saturation and demographic skew).
   - **Presentation Attack Detection (ISO/IEC 30107-3):**
     - *OULU-NPU*, *CASIA-FASD*, *CelebA-Spoof*, *SiW / SiW-M* (subject to institutional EULA; covering print, replay, 2D/3D mask, and illumination shifts).
   - **Consent-Based Pilot Capture:**
     - Small-scale election-commission pilot cohort (explicit signed consent, immediate post-evaluation erasure, covering target webcams, mobile front cameras, indoor/low-light/backlit conditions, eyeglasses, facial hair, and age/skin-tone diversity).

---

## 3. Strict Identity-Disjoint Splitting Rules

Every subject (`subjectId`) MUST belong to **exactly one** partition:

- **`train` (Optional — fine-tuning / model selection only; not modified by VoTex runtime)**
- **`validation` (Calibration partition):** Used exclusively to compare the three embedding aggregation strategies (`best_frame`, `quality_weighted`, `robust_multi_frame`) and to select operating thresholds (`matchThresholdRaw`, `padThreshold`).
- **`test` (Held-out reporting partition):** Evaluated **once** with frozen parameters selected on `validation`. Repeated threshold tuning against `test` is strictly prohibited.

`validateIdentityDisjointPartitions()` in [`scripts/evaluateBiometrics.ts`](../scripts/evaluateBiometrics.ts) automatically aborts with `PARTITION_IDENTITY_LEAKAGE` if a single `subjectId` appears in more than one partition.

---

## 4. Required Metrics & Statistical Methodology

All evaluation runs MUST report the following ISO/IEC 19795-1 and ISO/IEC 30107-3 metrics with **subject-clustered bootstrap 95% confidence intervals** (`B >= 1000` iterations, deterministic seed; resampling whole subject clusters rather than individual correlated frames):

### 4.1 1:1 Identity Verification (ISO/IEC 19795-1)
- **FAR / FMR** (False Accept / False Match Rate) @ operating point, plus 95% CI
- **FRR / FNMR** (False Reject / False Non-Match Rate) @ operating point, plus 95% CI
- **EER** (Equal Error Rate) & sampled **ROC / DET** curve coordinates
- **Aggregation Strategy Benchmark:** Head-to-head validation comparison of `best_frame`, `quality_weighted`, and `robust_multi_frame`

### 4.2 Presentation Attack Detection (ISO/IEC 30107-3)
- **APCER** (Attack Presentation Classification Error Rate) — overall AND per attack species (`printed_photo`, `screen_photo`, `video_replay`, `mask_2d`, `mask_3d`, `virtual_camera`, `deepfake`) plus worst-case species `maxApcer`
- **BPCER** (Bona Fide Presentation Classification Error Rate)
- **ACER** = `(APCER + BPCER) / 2`

### 4.3 Operational & Condition-Stratified Reliability
- **FTA** (Failure-to-Acquire rate)
- **Retry Rate** (mean and P95 capture retries)
- **End-to-End Latency** (`P50`, `P95`, `P99` in milliseconds)
- **Condition Breakdowns:** `lighting`, `blur`, `pose`, `glasses`, `facialHair`, `deviceTier`, and `resolution`

### 4.4 Offline Demographic Parity Audit
- **Privacy Rule:** Demographic attributes (`skinToneBucket`, `ageBucket`, `genderPresentation`) MUST NEVER be collected, inferred, or stored in the production voting database. They exist solely in authorized offline audit manifests.
- **Disparity Gate:** Any subgroup `FRR` or `BPCER` worst-to-best ratio exceeding **2.0x** triggers `parityWarning: true` and blocks calibration sign-off until investigated (subgroups with `< 30` genuine pairs are flagged `underpoweredWarning: true`).

---

## 5. Calibration Promotion Workflow

All thresholds currently shipped in [`config/biometricCalibration.json`](../config/biometricCalibration.json) are tagged `"calibrationStatus": "uncalibrated_hypothesis"`. To promote calibrated thresholds for a real election:

1. Verify model artifact integrity:
   ```bash
   npm run biometric:verify-models
   ```
2. Run the offline harness against the authorized evaluation manifest:
   ```bash
   npm run eval:biometrics -- --manifest /secure/eval/manifest.json --bootstrap 1000 --out-json /secure/eval/report.json --out-md /secure/eval/report.md
   ```
3. Review the generated Markdown report with the Reviewer and Security/Election Governance stakeholders:
   - Confirm `isSyntheticSelfTest: false` and `localRegistryValid: true`.
   - Confirm target `FAR`, `FRR`, worst-case `APCER`, `BPCER`, `FTA`, and demographic parity meet election policy.
4. Record the selected aggregation strategy, calibrated thresholds, `datasetId`, `modelVersion`, `modelSha256`, and report commit hash in [`config/biometricCalibration.json`](../config/biometricCalibration.json) and update `"calibrationStatus"` to `"empirically_calibrated"`.
5. Keep [`services/fallbackVerification.service.ts`](../services/fallbackVerification.service.ts) (dual-control supervised fallback + independent appeals) enabled so that no eligible voter is ever disenfranchised by false rejection (`FRR`) or failure to acquire (`FTA`).
