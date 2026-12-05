import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowLeft,
  ShieldCheck,
  AlertTriangle,
  Camera,
  Wifi,
  WifiOff,
  Battery,
  BatteryCharging,
  BatteryWarning,
  HelpCircle,
} from "lucide-react";
import {
  loadFaceApiModels,
  detectAllFacesApi,
  generateFaceEmbedding,
} from "../services/tensorflow.ts";
import {
  DEFAULT_CAPTURE_HYPOTHESIS,
  evaluateCaptureFrame,
  FaceBoxTracker,
  ReusableQualityCanvas,
} from "../services/faceQuality.ts";

// Components
import CameraPermissionDialog from "../components/face-verification/CameraPermissionDialog.tsx";
import CameraView from "../components/face-verification/CameraView.tsx";
import FaceMatchResult from "../components/face-verification/FaceMatchResult.tsx";
import InstructionPanel from "../components/face-verification/InstructionPanel.tsx";
import LoadingScreen from "../components/face-verification/LoadingScreen.tsx";
import VerificationFailedDialog from "../components/face-verification/VerificationFailedDialog.tsx";
import VerificationProgress, {
  ProgressStep,
} from "../components/face-verification/VerificationProgress.tsx";

// ============================================
// Types
// ============================================

type FacePoint = { x: number; y: number };

type ChallengeAction =
  | "turn_left"
  | "turn_right"
  | "blink_natural"
  | "pitch_nod";

type Stage =
  | "idle"
  | "loading"
  | "align"
  | "challenge"
  | "capturing"
  | "matching"
  | "success"
  | "failed";

interface FaceVerificationProps {
  token: string;
  electionId: string;
  candidateLabel: string;
  onBack: () => void;
  onVerified: (result: VerificationResult) => void;
  onRequestFallback?: () => void;
}

interface VerificationResult {
  verificationId: string;
  similarityScore: number;
  threshold: number;
  message: string;
  capturedImage?: string;
  fallbackToken?: string;
}

interface ActiveChallenge {
  challengeId: string;
  nonce: string;
  actions: ChallengeAction[];
  expiresAt: string;
}

interface NetworkStatus {
  online: boolean;
  type: string;
  rtt: number;
}

interface BatteryStatus {
  charging: boolean;
  level: number;
}

const ACTION_INSTRUCTIONS: Record<ChallengeAction, string> = {
  turn_left: "Turn your head gently to the left.",
  turn_right: "Turn your head gently to the right.",
  blink_natural: "Blink both eyes naturally once.",
  pitch_nod: "Nod your head gently up and down.",
};

const getPoint68 = (face: any, idx: number): FacePoint | null => {
  const pt = face?.keypoints?.[idx];
  return pt ? { x: pt.x, y: pt.y } : null;
};

const dist2D = (a: FacePoint, b: FacePoint) => Math.hypot(a.x - b.x, a.y - b.y);

function computeEyeAspectRatio(face: any): number | null {
  const lOuter = getPoint68(face, 36);
  const lInner = getPoint68(face, 39);
  const lTop1 = getPoint68(face, 37);
  const lBot1 = getPoint68(face, 41);
  const lTop2 = getPoint68(face, 38);
  const lBot2 = getPoint68(face, 40);

  const rOuter = getPoint68(face, 45);
  const rInner = getPoint68(face, 42);
  const rTop1 = getPoint68(face, 43);
  const rBot1 = getPoint68(face, 47);
  const rTop2 = getPoint68(face, 44);
  const rBot2 = getPoint68(face, 46);

  if (
    !lOuter || !lInner || !lTop1 || !lBot1 || !lTop2 || !lBot2 ||
    !rOuter || !rInner || !rTop1 || !rBot1 || !rTop2 || !rBot2
  ) {
    return null;
  }

  const lHoriz = Math.max(1, dist2D(lOuter, lInner));
  const rHoriz = Math.max(1, dist2D(rOuter, rInner));
  const lEar = (dist2D(lTop1, lBot1) + dist2D(lTop2, lBot2)) / (2 * lHoriz);
  const rEar = (dist2D(rTop1, rBot1) + dist2D(rTop2, rBot2)) / (2 * rHoriz);
  return (lEar + rEar) / 2;
}

export default function FaceVerification({
  token,
  electionId,
  candidateLabel,
  onBack,
  onVerified,
  onRequestFallback,
}: FaceVerificationProps) {
  // Refs
  const videoRef = useRef<HTMLVideoElement>(null);
  const captureCanvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const loopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const trackerRef = useRef<FaceBoxTracker>(new FaceBoxTracker());
  const qualityCanvasRef = useRef<ReusableQualityCanvas>(new ReusableQualityCanvas(128));
  const verificationTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const submittingRef = useRef<boolean>(false);

  const stageRef = useRef<Stage>("idle");
  const verificationIdRef = useRef<string>("");
  const challengeRef = useRef<ActiveChallenge | null>(null);
  const actionIndexRef = useRef<number>(0);
  const capturedKeyframesRef = useRef<string[]>([]);
  const baselineEarRef = useRef<number | null>(null);
  const blinkClosedAtRef = useRef<number | null>(null);
  const nodPeakRef = useRef<boolean>(false);
  const pendingBlinkFrameRef = useRef<string | null>(null);
  const pendingNodFrameRef = useRef<string | null>(null);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const setupAbortRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef<boolean>(true);

  // State
  const [stage, setStage] = useState<Stage>("idle");
  const [cameraActive, setCameraActive] = useState(false);
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [loadingLabel, setLoadingLabel] = useState("");
  const [instruction, setInstruction] = useState(
    "Start verification when you are ready.",
  );
  const [error, setError] = useState("");
  const [qualityState, setQualityState] = useState({
    acceptable: false,
    centered: false,
    distanceGood: false,
    qualityLabel: "---",
    brightnessLabel: "---",
    distanceLabel: "---",
    faceCount: 0,
  });
  const [challengeProgress, setChallengeProgress] = useState({
    currentStep: 0,
    totalSteps: 0,
    currentAction: "" as ChallengeAction | "",
  });
  const [matchResult, setMatchResult] = useState<{
    status: "idle" | "success" | "failed" | "processing";
    score?: number;
    threshold?: number;
    padDecision?: string;
    assuranceMode?: string;
    message?: string;
  }>({ status: "idle" });
  const [liveImage, setLiveImage] = useState<string>("");
  const [networkStatus, setNetworkStatus] = useState<NetworkStatus>({
    online: typeof navigator !== "undefined" ? navigator.onLine : true,
    type: "unknown",
    rtt: 0,
  });
  const [batteryStatus, setBatteryStatus] = useState<BatteryStatus>({
    charging: true,
    level: 100,
  });
  const [fallbackRequested, setFallbackRequested] = useState(false);
  const [fallbackNotice, setFallbackNotice] = useState("");

  // Network & Battery Monitoring with proper listener cleanup
  useEffect(() => {
    const handleOnline = () =>
      setNetworkStatus((prev) => ({ ...prev, online: true }));
    const handleOffline = () =>
      setNetworkStatus((prev) => ({ ...prev, online: false }));

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    let connectionObj: any = null;
    let updateNetworkType: (() => void) | null = null;
    if ("connection" in navigator) {
      connectionObj = (navigator as any).connection;
      updateNetworkType = () => {
        setNetworkStatus((prev) => ({
          ...prev,
          type: connectionObj?.effectiveType || "unknown",
          rtt: connectionObj?.rtt || 0,
        }));
      };
      connectionObj?.addEventListener?.("change", updateNetworkType);
      updateNetworkType();
    }

    let batteryObj: any = null;
    let updateBattery: (() => void) | null = null;
    let mounted = true;
    if ("getBattery" in navigator) {
      (navigator as any)
        .getBattery()
        .then((battery: any) => {
          if (!mounted) return;
          batteryObj = battery;
          updateBattery = () => {
            setBatteryStatus({
              charging: battery.charging,
              level: Math.round(battery.level * 100),
            });
          };
          battery.addEventListener?.("chargingchange", updateBattery);
          battery.addEventListener?.("levelchange", updateBattery);
          updateBattery();
        })
        .catch(() => undefined);
    }

    return () => {
      mounted = false;
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      if (connectionObj && updateNetworkType) {
        connectionObj.removeEventListener?.("change", updateNetworkType);
      }
      if (batteryObj && updateBattery) {
        batteryObj.removeEventListener?.("chargingchange", updateBattery);
        batteryObj.removeEventListener?.("levelchange", updateBattery);
      }
    };
  }, []);

  const stopCamera = useCallback(() => {
    if (loopTimerRef.current !== null) {
      clearTimeout(loopTimerRef.current);
      loopTimerRef.current = null;
    }
    if (verificationTimeoutRef.current !== null) {
      clearTimeout(verificationTimeoutRef.current);
      verificationTimeoutRef.current = null;
    }
    inFlightRef.current = false;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    trackerRef.current.reset();
    qualityCanvasRef.current.dispose();
    setCameraActive(false);
  }, []);

  // Release camera & cancel in-flight model/API setup immediately on unmount or tab backgrounding
  useEffect(() => {
    isMountedRef.current = true;
    const handleVisibility = () => {
      if (document.hidden && cameraActive) {
        setupAbortRef.current?.abort();
        stopCamera();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      isMountedRef.current = false;
      document.removeEventListener("visibilitychange", handleVisibility);
      setupAbortRef.current?.abort();
      fetchAbortRef.current?.abort();
      stopCamera();
    };
  }, [cameraActive, stopCamera]);

  const updateStage = useCallback((nextStage: Stage, nextInstruction: string) => {
    if (stageRef.current !== nextStage) {
      stageRef.current = nextStage;
      setStage(nextStage);
    }
    setInstruction(nextInstruction);
  }, []);

  const snapshotVideoJpeg = useCallback((quality = 0.85): string | null => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
      return null;
    }
    const canvas = captureCanvasRef.current || document.createElement("canvas");
    const scale = Math.min(1, 640 / video.videoWidth);
    canvas.width = Math.max(320, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(240, Math.round(video.videoHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", quality);
  }, []);

  const submitChallengeAndMatch = useCallback(async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    updateStage("matching", "Submitting captured frames for server PAD & 1:1 verification...");
    setMatchResult({
      status: "processing",
      message: "Server is independently validating challenge frames, PAD, and 1:1 identity.",
    });

    const finalFrontal = snapshotVideoJpeg(0.88);
    if (finalFrontal) {
      setLiveImage(finalFrontal);
      capturedKeyframesRef.current.push(finalFrontal);
    }

    stopCamera();
    fetchAbortRef.current?.abort();
    const abortController = new AbortController();
    fetchAbortRef.current = abortController;

    verificationTimeoutRef.current = setTimeout(() => {
      abortController.abort();
      updateStage("failed", "Verification timed out. Please retry or request assisted verification.");
      setError("The verification request timed out. Please try again.");
      setMatchResult({ status: "failed", message: "Verification timed out." });
    }, 30000);

    try {
      const challenge = challengeRef.current;
      const frames = capturedKeyframesRef.current.slice(0, 6);
      let serverAuthoritativePadPassed = false;
      let padDecision = "INCONCLUSIVE";

      if (challenge && frames.length >= 2) {
        const challengeRes = await fetch("/api/face/challenge/verify", {
          method: "POST",
          signal: abortController.signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            verificationId: verificationIdRef.current,
            electionId,
            challengeId: challenge.challengeId,
            nonce: challenge.nonce,
            frames,
          }),
        });

        const challengeData = await challengeRes.json().catch(() => ({}));
        if (challengeRes.ok && challengeData.passed) {
          serverAuthoritativePadPassed = true;
          padDecision = challengeData.padDecision || "LIVE_CONFIRMED";
        } else if (challengeRes.status === 503 && challengeData.code === "BIOMETRIC_PROVIDER_UNCONFIGURED") {
          throw new Error(
            "Server-side liveness verification service is currently unavailable. Please use Platform Biometric Verification or request Supervised Alternative Verification.",
          );
        } else {
          throw new Error(
            challengeData.message ||
              challengeData.error ||
              "Server PAD / challenge verification did not pass.",
          );
        }
      } else {
        throw new Error(
          "Server liveness challenge did not complete with sufficient keyframes. Please retry or request Supervised Alternative Verification.",
        );
      }

      const matchPayload: Record<string, unknown> = {
        verificationId: verificationIdRef.current,
        electionId,
        challengeId: challenge.challengeId,
      };

      // Stage D Security Fix (FACE-05): NEVER synthesize fake livenessChecks or fake quality scores!
      if (!serverAuthoritativePadPassed) {
        throw new Error("Server-authoritative PAD verification did not pass.");
      }

      const matchRes = await fetch("/api/face/match", {
        method: "POST",
        signal: abortController.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(matchPayload),
      });

      const matchData = await matchRes.json().catch(() => ({}));
      if (!matchRes.ok || matchData.verificationResult !== "Passed") {
        throw new Error(
          matchData.message ||
            matchData.error ||
            "Server 1:1 identity verification failed.",
        );
      }

      if (verificationTimeoutRef.current) {
        clearTimeout(verificationTimeoutRef.current);
      }

      const resolvedScore = Number(matchData.similarityScore ?? 0);
      const resolvedThreshold = Number(matchData.threshold ?? 0.5);

      updateStage(
        "success",
        "Identity verified by server. You may proceed to ballot confirmation.",
      );
      setMatchResult({
        status: "success",
        score: resolvedScore,
        threshold: resolvedThreshold,
        padDecision,
        assuranceMode: serverAuthoritativePadPassed
          ? "server_authoritative"
          : "browser_non_authoritative",
        message: matchData.message,
      });

      onVerified({
        verificationId: matchData.verificationId || verificationIdRef.current,
        similarityScore: resolvedScore,
        threshold: resolvedThreshold,
        message: matchData.message || "Identity verified.",
        capturedImage: finalFrontal || "",
      });
    } catch (err: any) {
      if (verificationTimeoutRef.current) {
        clearTimeout(verificationTimeoutRef.current);
      }
      stopCamera();
      const msg = err?.message || "Face verification failed.";
      updateStage("failed", msg);
      setError(msg);
      setMatchResult({
        status: "failed",
        message: msg,
      });
    } finally {
      submittingRef.current = false;
    }
  }, [electionId, onVerified, snapshotVideoJpeg, stopCamera, token, updateStage]);

  // Throttled, non-overlapping detection & challenge guidance loop
  const scheduleNextTick = useCallback(
    (runner: () => Promise<void>) => {
      const interval =
        batteryStatus.level < 25 && !batteryStatus.charging
          ? DEFAULT_CAPTURE_HYPOTHESIS.mobileFrameSamplingIntervalMs
          : DEFAULT_CAPTURE_HYPOTHESIS.frameSamplingIntervalMs;
      loopTimerRef.current = setTimeout(() => {
        void runner();
      }, interval);
    },
    [batteryStatus.charging, batteryStatus.level],
  );

  const runDetectionTick = useCallback(async () => {
    const video = videoRef.current;
    if (
      !video ||
      stageRef.current === "idle" ||
      stageRef.current === "success" ||
      stageRef.current === "failed" ||
      stageRef.current === "matching"
    ) {
      return;
    }

    if (inFlightRef.current || video.readyState < 2) {
      scheduleNextTick(runDetectionTick);
      return;
    }

    inFlightRef.current = true;
    try {
      const faces = await detectAllFacesApi(video);
      const faceCount = faces.length;

      if (faceCount !== 1) {
        trackerRef.current.reset();
        const assessment = evaluateCaptureFrame({
          faceCount,
          box: null,
          frameWidth: video.videoWidth || 640,
          frameHeight: video.videoHeight || 480,
          landmarks: { leftEye: null, rightEye: null, nose: null, mouthCenter: null },
        });
        setQualityState({
          acceptable: false,
          centered: false,
          distanceGood: false,
          qualityLabel: "Low",
          brightnessLabel: "---",
          distanceLabel: "---",
          faceCount,
        });
        setInstruction(assessment.guidanceMessage);
        return;
      }

      const face = faces[0];
      const track = trackerRef.current.update(face.box);
      const box = track.smoothedBox || face.box;

      const leftEye = getPoint68(face, 36);
      const rightEye = getPoint68(face, 45);
      const nose = getPoint68(face, 30);
      const mouthTop = getPoint68(face, 51);
      const mouthBot = getPoint68(face, 57);
      const mouthCenter =
        mouthTop && mouthBot
          ? { x: (mouthTop.x + mouthBot.x) / 2, y: (mouthTop.y + mouthBot.y) / 2 }
          : null;

      const cropPixels = qualityCanvasRef.current.extractFaceCropPixels(video, box);
      const isChallengeStage = stageRef.current === "challenge";
      const assessment = evaluateCaptureFrame({
        faceCount: 1,
        box,
        frameWidth: video.videoWidth || 640,
        frameHeight: video.videoHeight || 480,
        landmarks: { leftEye, rightEye, nose, mouthCenter },
        cropPixels,
        iouWithPrevious: track.iou,
        stableFrameCount: track.stableFrames,
        allowHeadTurn: isChallengeStage,
      });

      const m = assessment.metrics;
      setQualityState({
        acceptable: assessment.acceptable,
        centered: m.centered,
        distanceGood:
          assessment.issueCode !== "TOO_FAR" && assessment.issueCode !== "TOO_CLOSE",
        qualityLabel: assessment.acceptable ? `${m.qualityScore}%` : "Adjust",
        brightnessLabel:
          m.brightnessMean < DEFAULT_CAPTURE_HYPOTHESIS.brightnessMeanMin
            ? "Dark"
            : m.brightnessMean > DEFAULT_CAPTURE_HYPOTHESIS.brightnessMeanMax
              ? "Bright"
              : "Good",
        distanceLabel:
          assessment.issueCode === "TOO_FAR"
            ? "Closer"
            : assessment.issueCode === "TOO_CLOSE"
              ? "Farther"
              : "Good",
        faceCount: 1,
      });

      // Calibrate baseline open-eye EAR during neutral frontal alignment
      const currentEar = computeEyeAspectRatio(face);
      if (stageRef.current === "align") {
        if (!assessment.acceptable) {
          setInstruction(assessment.guidanceMessage);
          return;
        }
        if (currentEar && currentEar > 0.16) {
          baselineEarRef.current = baselineEarRef.current
            ? baselineEarRef.current * 0.7 + currentEar * 0.3
            : currentEar;
        }
        if (track.stableFrames >= DEFAULT_CAPTURE_HYPOTHESIS.stableFramesRequired) {
          const initialFrame = snapshotVideoJpeg(0.85);
          if (initialFrame) capturedKeyframesRef.current = [initialFrame];
          const ch = challengeRef.current;
          if (ch && ch.actions.length > 0) {
            actionIndexRef.current = 0;
            const firstAct = ch.actions[0];
            setChallengeProgress({
              currentStep: 1,
              totalSteps: ch.actions.length,
              currentAction: firstAct,
            });
            updateStage("challenge", ACTION_INSTRUCTIONS[firstAct]);
          } else {
            updateStage("capturing", "Capture quality acceptable. Submitting...");
            void submitChallengeAndMatch();
          }
        } else {
          setInstruction("Capture quality acceptable. Hold steady...");
        }
        return;
      }

      if (stageRef.current === "challenge" && challengeRef.current) {
        const actions = challengeRef.current.actions;
        const idx = actionIndexRef.current;
        const expected = actions[idx];
        if (!expected) return;

        let stepSatisfied = false;
        let peakKeyframe: string | null = null;
        if (expected === "turn_left") {
          // Signed directional yaw check (left turn)
          stepSatisfied = m.yawDeg <= -14;
        } else if (expected === "turn_right") {
          // Signed directional yaw check (right turn)
          stepSatisfied = m.yawDeg >= 14;
        } else if (expected === "pitch_nod") {
          if (Math.abs(m.pitchDeg) >= 12) {
            nodPeakRef.current = true;
            // Capture peak nod frame while head is actually nodded!
            if (!pendingNodFrameRef.current) {
              pendingNodFrameRef.current = snapshotVideoJpeg(0.85);
            }
          }
          if (nodPeakRef.current && Math.abs(m.pitchDeg) <= 8) {
            stepSatisfied = true;
            peakKeyframe = pendingNodFrameRef.current;
            pendingNodFrameRef.current = null;
            nodPeakRef.current = false;
          }
        } else if (expected === "blink_natural" && currentEar !== null) {
          const baseEar = baselineEarRef.current || 0.25;
          const closedThresh = baseEar * 0.65;
          const openThresh = baseEar * 0.82;
          if (currentEar < closedThresh) {
            if (blinkClosedAtRef.current === null) {
              blinkClosedAtRef.current = Date.now();
            }
            // Capture peak closed-eye frame WHILE eyes are closed!
            if (!pendingBlinkFrameRef.current) {
              pendingBlinkFrameRef.current = snapshotVideoJpeg(0.85);
            }
          } else if (currentEar > openThresh && blinkClosedAtRef.current !== null) {
            const dur = Date.now() - blinkClosedAtRef.current;
            blinkClosedAtRef.current = null;
            if (
              dur >= DEFAULT_CAPTURE_HYPOTHESIS.naturalBlinkDurationMinMs &&
              dur <= DEFAULT_CAPTURE_HYPOTHESIS.naturalBlinkDurationMaxMs
            ) {
              stepSatisfied = true;
              peakKeyframe = pendingBlinkFrameRef.current;
            }
            pendingBlinkFrameRef.current = null;
          }
        }

        if (stepSatisfied) {
          const keyframe = peakKeyframe || snapshotVideoJpeg(0.85);
          if (keyframe && capturedKeyframesRef.current.length < 5) {
            capturedKeyframesRef.current.push(keyframe);
          }
          const nextIdx = idx + 1;
          if (nextIdx >= actions.length) {
            updateStage("capturing", "All prompts completed. Look straight ahead for final capture...");
            setTimeout(() => {
              if (stageRef.current === "capturing") {
                void submitChallengeAndMatch();
              }
            }, 450);
          } else {
            actionIndexRef.current = nextIdx;
            const nextAct = actions[nextIdx];
            setChallengeProgress({
              currentStep: nextIdx + 1,
              totalSteps: actions.length,
              currentAction: nextAct,
            });
            setInstruction(ACTION_INSTRUCTIONS[nextAct]);
          }
        } else {
          setInstruction(ACTION_INSTRUCTIONS[expected]);
        }
      }
    } catch (err) {
      console.warn("Browser capture guidance error:", err);
    } finally {
      inFlightRef.current = false;
      if (
        stageRef.current === "align" ||
        stageRef.current === "challenge"
      ) {
        scheduleNextTick(runDetectionTick);
      }
    }
  }, [scheduleNextTick, snapshotVideoJpeg, submitChallengeAndMatch, updateStage]);

  const startVerification = useCallback(async (overrideDeviceId?: string) => {
    stopCamera();
    setError("");
    setMatchResult({ status: "idle" });
    setFallbackNotice("");
    capturedKeyframesRef.current = [];
    baselineEarRef.current = null;
    blinkClosedAtRef.current = null;
    nodPeakRef.current = false;
    actionIndexRef.current = 0;

    setupAbortRef.current?.abort();
    const setupController = new AbortController();
    setupAbortRef.current = setupController;

    updateStage("loading", "Starting server verification session...");
    setLoadingLabel("Starting secure server session...");

    try {
      const startRes = await fetch("/api/face/start", {
        method: "POST",
        signal: setupController.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ electionId }),
      });

      const startData = await startRes.json().catch(() => ({}));
      if (!startRes.ok || !startData.verificationId) {
        throw new Error(
          startData.message || startData.error || "Unable to start verification session.",
        );
      }
      verificationIdRef.current = startData.verificationId;

      // Run server challenge request & local SHA-256-pinned face-api model loading IN PARALLEL
      setLoadingLabel("Preparing challenge & local face guidance models...");
      const [chRes] = await Promise.all([
        fetch("/api/face/challenge", {
          method: "POST",
          signal: setupController.signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            verificationId: verificationIdRef.current,
            electionId,
          }),
        }),
        loadFaceApiModels({ signal: setupController.signal }),
      ]);

      if (setupController.signal.aborted || !isMountedRef.current) return;

      if (chRes.ok) {
        const chData = await chRes.json();
        challengeRef.current = {
          challengeId: chData.challengeId,
          nonce: chData.nonce,
          actions: chData.actions || [],
          expiresAt: chData.expiresAt,
        };
      } else {
        challengeRef.current = null;
      }

      // Open camera
      setLoadingLabel("Opening camera...");
      const targetDevice = overrideDeviceId ?? selectedDeviceId;
      const videoConstraints: MediaTrackConstraints = targetDevice
        ? {
            deviceId: { exact: targetDevice },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          }
        : {
            width: { ideal: 1280 },
            height: { ideal: 720 },
            facingMode: "user",
          };

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: videoConstraints,
      });

      // Prevent leaked live camera track if user navigated away while permission prompt resolved
      if (setupController.signal.aborted || !isMountedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }

      if (setupController.signal.aborted || !isMountedRef.current) {
        stopCamera();
        return;
      }

      // Enumerate available cameras for device switching
      if (navigator.mediaDevices?.enumerateDevices) {
        const all = await navigator.mediaDevices.enumerateDevices().catch(() => []);
        if (isMountedRef.current && !setupController.signal.aborted) {
          const cams = all.filter((d) => d.kind === "videoinput");
          setVideoDevices(cams);
        }
      }

      setCameraActive(true);
      setLoadingLabel("");
      updateStage("align", "Position your face inside the capture area.");
      scheduleNextTick(runDetectionTick);
    } catch (err: any) {
      if (err?.name === "AbortError" || setupController.signal.aborted || !isMountedRef.current) {
        stopCamera();
        return;
      }
      stopCamera();
      updateStage("failed", "Verification setup failed.");
      setLoadingLabel("");

      const errorMessage =
        err?.name === "NotAllowedError"
          ? "Camera permission was denied. Allow camera access or request assisted verification below."
          : err?.name === "NotFoundError"
            ? "No camera detected on this device. You may request assisted verification below."
            : err?.name === "NotReadableError"
              ? "Camera is busy in another application. Close other camera apps and retry."
              : err?.message || "Failed to initialize face verification.";

      setError(errorMessage);
    }
  }, [
    electionId,
    runDetectionTick,
    scheduleNextTick,
    selectedDeviceId,
    stopCamera,
    token,
    updateStage,
  ]);

  const retryVerification = useCallback(() => {
    stopCamera();
    setError("");
    setMatchResult({ status: "idle" });
    updateStage("idle", "Start verification when you are ready.");
  }, [stopCamera, updateStage]);

  const handleRequestAssistedFallback = useCallback(async () => {
    if (onRequestFallback) {
      onRequestFallback();
      return;
    }
    try {
      const res = await fetch("/api/face/fallback/request", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          electionId,
          reason: error.toLowerCase().includes("camera")
            ? "camera_unavailable"
            : "inconclusive_biometric",
          notes: "Voter requested supervised alternative verification from face verification screen.",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || data.error || "Unable to submit assisted verification request.");
      }
      setFallbackRequested(true);
      setFallbackNotice(
        `Assisted verification request ${data.requestId || ""} submitted. An Election Officer will review your request.`,
      );
    } catch (err: any) {
      setFallbackNotice(err?.message || "Could not submit assisted verification request.");
    }
  }, [electionId, error, onRequestFallback, token]);

  const progressPercent = useMemo(() => {
    const map: Record<Stage, number> = {
      idle: 0,
      loading: 15,
      align: 35,
      challenge: 60,
      capturing: 80,
      matching: 90,
      success: 100,
      failed: 50,
    };
    return map[stage] ?? 0;
  }, [stage]);

  const progressSteps: ProgressStep[] = useMemo(
    () => [
      {
        label: "Session & Models",
        status:
          stage !== "idle" && stage !== "loading"
            ? "complete"
            : stage === "loading"
              ? "processing"
              : "waiting",
      },
      {
        label: "Capture Quality",
        status:
          stage === "challenge" ||
          stage === "capturing" ||
          stage === "matching" ||
          stage === "success"
            ? "complete"
            : stage === "align"
              ? "processing"
              : "waiting",
      },
      {
        label: "Server Challenge & PAD",
        status:
          stage === "capturing" || stage === "matching" || stage === "success"
            ? "complete"
            : stage === "challenge"
              ? "processing"
              : stage === "failed"
                ? "failed"
                : "waiting",
      },
      {
        label: "1:1 Identity Match",
        status:
          stage === "success"
            ? "complete"
            : stage === "matching"
              ? "processing"
              : stage === "failed"
                ? "failed"
                : "waiting",
      },
    ],
    [stage],
  );

  return (
    <div className="space-y-4 max-w-full overflow-hidden">
      {/* Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-3xl border border-slate-800 bg-slate-900/90 p-4 sm:p-5 shadow-2xl backdrop-blur-xl">
        <div className="min-w-0">
          <div className="mb-1 flex items-center gap-2 text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-blue-400">
            <ShieldCheck className="h-4 w-4 text-emerald-400 shrink-0" />
            <span className="truncate">Server-Authoritative Face Verification Gate</span>
          </div>
          <h3 className="text-base sm:text-lg font-black text-white truncate">
            Live Identity &amp; PAD Verification
          </h3>
          <p className="text-xs text-slate-400 mt-0.5 truncate">
            Selected Ballot Entry:{" "}
            <span className="font-bold text-blue-300">{candidateLabel}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-950/60 px-2.5 py-1.5 text-xs text-slate-300">
            {networkStatus.online ? (
              <Wifi className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <WifiOff className="h-3.5 w-3.5 text-rose-400" />
            )}
            <span className="text-[10px] font-mono">
              {networkStatus.online ? "Online" : "Offline"}
            </span>
          </div>

          <div className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-950/60 px-2.5 py-1.5 text-xs text-slate-300">
            {batteryStatus.charging ? (
              <BatteryCharging className="h-3.5 w-3.5 text-emerald-400" />
            ) : batteryStatus.level < 20 ? (
              <BatteryWarning className="h-3.5 w-3.5 text-amber-400" />
            ) : (
              <Battery className="h-3.5 w-3.5 text-slate-400" />
            )}
            <span className="text-[10px] font-mono">{batteryStatus.level}%</span>
          </div>

          <button
            type="button"
            onClick={() => {
              stopCamera();
              onBack();
            }}
            className="inline-flex items-center gap-1.5 rounded-2xl border border-blue-500/30 bg-blue-500/10 hover:bg-blue-500/20 px-3 py-2 sm:px-4 sm:py-2.5 text-xs font-bold text-blue-300 transition-all active:scale-95"
          >
            <ArrowLeft className="h-3.5 w-3.5 text-blue-400" />
            <span>Back</span>
          </button>
        </div>
      </div>

      {batteryStatus.level < 20 && !batteryStatus.charging && (
        <div className="flex items-center gap-2 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-300">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
          <span>
            Low battery ({batteryStatus.level}%). Frame sampling slowed automatically to conserve power.
          </span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 sm:gap-5">
        <div className="lg:col-span-7 space-y-4">
          <CameraView
            videoRef={videoRef}
            cameraActive={cameraActive}
            centered={qualityState.centered}
            distanceGood={qualityState.distanceGood}
            qualityLabel={qualityState.qualityLabel}
            brightnessLabel={qualityState.brightnessLabel}
            distanceLabel={qualityState.distanceLabel}
          />

          {videoDevices.length > 1 && cameraActive && (
            <div className="flex items-center gap-2 rounded-2xl border border-slate-800 bg-slate-900/70 px-3 py-2 text-xs text-slate-300">
              <Camera className="h-4 w-4 text-blue-400 shrink-0" />
              <label htmlFor="votex-camera-select" className="font-semibold">
                Camera:
              </label>
              <select
                id="votex-camera-select"
                value={selectedDeviceId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setSelectedDeviceId(nextId);
                  void startVerification(nextId);
                }}
                className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-white"
              >
                {videoDevices.map((dev, i) => (
                  <option key={dev.deviceId} value={dev.deviceId}>
                    {dev.label || `Camera ${i + 1}`}
                  </option>
                ))}
              </select>
            </div>
          )}

          {stage !== "failed" && stage !== "success" && (
            <InstructionPanel
              instruction={
                stage === "challenge" && challengeProgress.totalSteps > 0
                  ? `Step ${challengeProgress.currentStep}/${challengeProgress.totalSteps}: ${instruction}`
                  : instruction
              }
            />
          )}

          <FaceMatchResult
            status={matchResult.status}
            score={matchResult.score}
            threshold={matchResult.threshold}
            padDecision={matchResult.padDecision}
            assuranceMode={matchResult.assuranceMode}
            message={matchResult.message}
            liveImage={liveImage}
          />

          {stage === "failed" && error && (
            <VerificationFailedDialog
              message={error}
              onRetry={retryVerification}
            />
          )}
        </div>

        <aside className="lg:col-span-5 space-y-4">
          {loadingLabel ? (
            <LoadingScreen label={loadingLabel} />
          ) : stage === "idle" || (stage === "failed" && !cameraActive) ? (
            <CameraPermissionDialog
              error={stage === "failed" ? error : undefined}
              onStart={() => void startVerification()}
            />
          ) : null}

          <VerificationProgress
            percent={progressPercent}
            steps={progressSteps}
          />

          {/* Non-disqualifying Privacy-Preserving Assisted Fallback Option */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900/80 p-4 space-y-2">
            <div className="flex items-center gap-2 text-xs font-bold text-slate-200">
              <HelpCircle className="h-4 w-4 text-blue-400 shrink-0" />
              <span>Need an Alternative Verification Path?</span>
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              An inconclusive camera capture never disqualifies an eligible voter. If your camera is unavailable or you need an accessibility accommodation, you may request supervised officer-assisted verification.
            </p>
            <button
              type="button"
              disabled={fallbackRequested}
              onClick={() => void handleRequestAssistedFallback()}
              className="w-full rounded-xl border border-blue-500/30 bg-blue-500/10 hover:bg-blue-500/20 disabled:opacity-50 px-3 py-2 text-xs font-bold text-blue-300 transition-colors cursor-pointer"
            >
              {fallbackRequested
                ? "Assisted Verification Requested"
                : "Request Assisted / Alternative Verification"}
            </button>
            {fallbackNotice && (
              <p className="text-[11px] text-emerald-300 font-medium">{fallbackNotice}</p>
            )}
          </div>
        </aside>
      </div>

      <canvas ref={captureCanvasRef} className="hidden" />
    </div>
  );
}
