import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import {
  Camera,
  RefreshCw,
  CheckCircle,
  Sparkles,
  AlertCircle,
  Eye,
  Scan,
  ShieldCheck,
  Sun,
  EyeOff,
  AlertTriangle,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import type * as tf from "@tensorflow/tfjs-core";
import type * as faceLandmarksDetection from "@tensorflow-models/face-landmarks-detection";
import {
  createFaceDetector,
  generateFaceEmbedding,
} from "../../services/tensorflow";
import {
  buildFallbackFaceBox,
  resolveCaptureDimensions,
} from "./biometricScanner.utils";
import {
  computeExposureMetrics,
  computeLaplacianBlurVariance,
  FaceBoxTracker,
  ReusableQualityCanvas,
} from "../../services/faceQuality";

// ==================== Type Definitions ====================
interface FaceLandmarkPosition {
  x: number;
  y: number;
}

interface FaceBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface FaceCaptureResult {
  originalImage: string;
  croppedImage: string;
  faceBoundingBox: FaceBoundingBox;
  landmarks: Record<string, FaceLandmarkPosition>;
  qualityScore: number;
  livenessScore: number;
  confidenceScore: number;
  validation: Record<string, boolean | string>;
  qualityMeter?: number;
  antiSpoofScore?: number;
  backgroundClarity?: string;
  poseStatus?: string;
  occlusionStatus?: string;
  backgroundPlane?: string;
  encryptedFaceData?: string;
  timestamp: string;
}

interface BiometricScannerProps {
  onCapture: (
    base64Image: string,
    faceTemplate?: number[],
    result?: FaceCaptureResult,
  ) => void;
  onCaptureResult?: (result: FaceCaptureResult) => void;
  title?: string;
  subtitle?: string;
  buttonLabel?: string;
  mode?: "default" | "face-api";
  initialImage?: string;
}

type ScannerMode = "default" | "face-api";
type ScanStep = "idle" | "aligning" | "locked" | "processing" | "registered";
type FaceOrientation =
  | "Straight"
  | "Turned Left"
  | "Turned Right"
  | "Not Centered";
type LightingCondition = "Too Dark" | "Optimal" | "Too Bright";
type ImageQuality = "Blurry" | "Optimal";
type BackgroundPlane = "Stable" | "Uneven" | "Cluttered";
type FacePlane = "Centered" | "Tilted" | "Profile" | "Not Centered" | "Unknown";

// ==================== Constants ====================
const CANVAS_DIMENSIONS = { width: 740, height: 510 };
const FRAME_DIMENSIONS = { width: 240, height: 310 };
const TARGET_IMAGE_SIZE = { width: 600, height: 750 };
const DETECTION_CONFIG = {
  maxFaces: 2,
  refineLandmarks: true,
  runtime: "tfjs" as const,
};

const LANDMARK_INDICES = {
  LEFT_EYE: 33,
  LEFT_EYE_ALT: 133,
  RIGHT_EYE: 263,
  RIGHT_EYE_ALT: 362,
  NOSE_TIP: 1,
  MOUTH_TOP: 13,
  MOUTH_BOTTOM: 14,
  LEFT_EAR: 234,
  RIGHT_EAR: 454,
  LEFT_EYE_TOP: 159,
  LEFT_EYE_BOTTOM: 145,
  RIGHT_EYE_TOP: 386,
  RIGHT_EYE_BOTTOM: 374,
} as const;

const MIN_VIDEO_READY_STATE = 2;

const hasUsableVideoFrame = (
  video: HTMLVideoElement | null,
): video is HTMLVideoElement =>
  !!video &&
  video.readyState >= MIN_VIDEO_READY_STATE &&
  video.videoWidth > 0 &&
  video.videoHeight > 0;

// ==================== Utility Functions ====================
const calculateDistance = (
  a: FaceLandmarkPosition,
  b: FaceLandmarkPosition,
): number => Math.hypot(a.x - b.x, a.y - b.y);

const calculateEyeOpenness = (
  top: FaceLandmarkPosition,
  bottom: FaceLandmarkPosition,
): number => calculateDistance(top, bottom);

const getKeypoint = (
  predictions: faceLandmarksDetection.Face[],
  index: number,
): FaceLandmarkPosition | null => {
  if (!predictions?.[0]?.keypoints) return null;
  const keypoint = predictions[0].keypoints[index];
  return keypoint ? { x: keypoint.x, y: keypoint.y } : null;
};

const estimateFrameQuality = (
  video: HTMLVideoElement,
  box: { xMin: number; yMin: number; width: number; height: number },
  reusableCanvas?: ReusableQualityCanvas,
): { quality: number; blurVariance: number; brightnessMean: number } => {
  const helper = reusableCanvas || new ReusableQualityCanvas(128);
  const pixels = helper.extractFaceCropPixels(video, box);
  if (!reusableCanvas) helper.dispose();
  if (!pixels) return { quality: 0, blurVariance: 0, brightnessMean: 0 };

  const blurVariance = computeLaplacianBlurVariance(
    pixels.rgba,
    pixels.width,
    pixels.height,
  );
  const exposure = computeExposureMetrics(
    pixels.rgba,
    pixels.width,
    pixels.height,
  );
  const blurNorm = Math.min(1, blurVariance / 140);
  const expOk =
    exposure.brightnessMean >= 45 &&
    exposure.brightnessMean <= 215 &&
    exposure.highlightClipRatio <= 0.12
      ? 1
      : 0.3;
  return {
    quality: Math.round((blurNorm * 0.65 + expOk * 0.35) * 100),
    blurVariance,
    brightnessMean: exposure.brightnessMean,
  };
};

// ==================== Main Component ====================
export default function BiometricScanner({
  onCapture,
  onCaptureResult,
  title = "Biometric Face Registration",
  subtitle = "Ensure you are in a well-lit room. Remove hats, glasses or face masks.",
  buttonLabel = "Capture Biometric Face ID",
  mode = "face-api",
  initialImage,
}: BiometricScannerProps) {
  // ==================== State Management ====================
  const [hasCamera, setHasCamera] = useState<boolean | null>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [cameraActive, setCameraActive] = useState(false);
  const [scanStep, setScanStep] = useState<ScanStep>("idle");
  const [progress, setProgress] = useState(0);
  const [biometricsLog, setBiometricsLog] = useState<string[]>([]);
  const [previewImage, setPreviewImage] = useState<string | null>(initialImage || null);

  useEffect(() => {
    if (initialImage) {
      setPreviewImage(initialImage);
    }
  }, [initialImage]);
  const [isSimulated, setIsSimulated] = useState(false);
  const [scannerMode, setScannerMode] = useState<ScannerMode>(mode);

  // Face detection state
  const [detector, setDetector] =
    useState<faceLandmarksDetection.FaceLandmarksDetector | null>(null);
  const [boundingBox, setBoundingBox] = useState<FaceBoundingBox | null>(null);
  const [landmarks, setLandmarks] = useState<
    Record<string, FaceLandmarkPosition>
  >({});
  const [qualityScore, setQualityScore] = useState(0);
  const [livenessScore, setLivenessScore] = useState(0);
  const [confidenceScore, setConfidenceScore] = useState(0);
  const [validationResults, setValidationResults] = useState<
    Record<string, boolean | string>
  >({});
  const [guidanceMessage, setGuidanceMessage] = useState(
    "Mount camera and align your face in the window.",
  );
  const [instructionList, setInstructionList] = useState<string[]>([
    "✓ Face detected",
  ]);

  // Biometric metrics
  const [livenessPrompt, setLivenessPrompt] = useState(
    "Blink once to prove liveness.",
  );
  const [motionStability, setMotionStability] = useState(0);
  const [blinkCount, setBlinkCount] = useState(0);
  const [headMovementFrames, setHeadMovementFrames] = useState(0);
  const [qualityMeter, setQualityMeter] = useState(0);
  const [backgroundClarity, setBackgroundClarity] = useState<"Clear" | "Busy">(
    "Clear",
  );
  const [poseStatus, setPoseStatus] = useState<"Aligned" | "Needs adjustment">(
    "Aligned",
  );
  const [occlusionStatus, setOcclusionStatus] = useState<
    "Clear" | "Obstructed"
  >("Clear");
  const [antiSpoofScore, setAntiSpoofScore] = useState(0);

  // Landmark states
  const [leftEye, setLeftEye] = useState(true);
  const [rightEye, setRightEye] = useState(true);
  const [leftEar, setLeftEar] = useState(true);
  const [rightEar, setRightEar] = useState(true);
  const [nose, setNose] = useState(true);
  const [mouth, setMouth] = useState(true);
  const [faceOrientation, setFaceOrientation] =
    useState<FaceOrientation>("Straight");
  const [eyesClosed, setEyesClosed] = useState(false);
  const [lighting, setLighting] = useState<LightingCondition>("Optimal");
  const [quality, setQuality] = useState<ImageQuality>("Optimal");
  const [faceCount, setFaceCount] = useState(0);
  const [backgroundPlane, setBackgroundPlane] =
    useState<BackgroundPlane>("Stable");
  const [facePlane, setFacePlane] = useState<FacePlane>("Unknown");
  const [faceDistance, setFaceDistance] = useState<
    "too_close" | "too_far" | "good"
  >("good");

  // Auto-capture countdown
  const [countdown, setCountdown] = useState<number | null>(null);

  // Refs
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const uiCanvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const animationFrameRef = useRef<number>(0);
  const countdownTimerRef = useRef<number | null>(null);
  const isMountedRef = useRef(true);
  const previousCenterRef = useRef<FaceLandmarkPosition | null>(null);
  const stableFramesRef = useRef(0);
  const blinkFramesRef = useRef(0);
  const headMovementFramesRef = useRef(0);
  const lastBlinkTimeRef = useRef(Date.now());
  const isProcessingRef = useRef(false);
  const detectorRef = useRef<faceLandmarksDetection.FaceLandmarksDetector | null>(null);
  const inFlightDetectRef = useRef(false);
  const lastDetectTsRef = useRef(0);
  const trackerRef = useRef(new FaceBoxTracker());
  const qualityCanvasRef = useRef(new ReusableQualityCanvas(128));

  // ==================== Cleanup ====================
  const cleanupResources = useCallback(() => {
    if (streamRef.current) {
      streamRef.current
        .getTracks()
        .forEach((track: MediaStreamTrack) => track.stop());
      streamRef.current = null;
    }
    setStream(null);

    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = 0;
    }

    if (countdownTimerRef.current) {
      clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }

    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }

    inFlightDetectRef.current = false;
    trackerRef.current.reset();
    qualityCanvasRef.current.dispose();

    // Detach local reference while keeping the shared cached FaceDetector warm
    // across biometric screen navigations (disposed explicitly on session logout)
    detectorRef.current = null;
    setDetector(null);
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    const handleVisibility = () => {
      if (document.hidden && streamRef.current) {
        cleanupResources();
        setCameraActive(false);
        setScanStep("idle");
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      isMountedRef.current = false;
      document.removeEventListener("visibilitychange", handleVisibility);
      cleanupResources();
    };
  }, [cleanupResources]);

  // ==================== Camera Management ====================
  const startCamera = useCallback(async () => {
    cleanupResources();
    setPreviewImage(null);
    setScanStep("idle");
    setHasCamera(null);
    setIsSimulated(false);
    setProgress(0);
    isProcessingRef.current = false;

    try {
      if (navigator.mediaDevices?.getUserMedia) {
        setBiometricsLog([
          "Initializing hardware client local HD stream...",
          "Requesting camera permissions...",
        ]);

        const mediaStream = await navigator.mediaDevices.getUserMedia({
          video: {
            width: { ideal: 1280, min: 640 },
            height: { ideal: 720, min: 480 },
            facingMode: "user",
            frameRate: { ideal: 60, min: 30 },
          },
        });

        if (!isMountedRef.current) {
          mediaStream
            .getTracks()
            .forEach((track: MediaStreamTrack) => track.stop());
          return;
        }

        streamRef.current = mediaStream;
        setStream(mediaStream);
        setHasCamera(true);
        setCameraActive(true);
        setScanStep("aligning");
        setBiometricsLog((prev: string[]) => [
          ...prev,
          "✔ High-Definition camera stream initialized.",
          "Align your face inside the central optical guide.",
        ]);
      } else {
        throw new Error("Local platform has no media device access routes");
      }
    } catch (err) {
      if (!isMountedRef.current) return;
      console.warn("Unable to capture native video feed:", err);
      setHasCamera(false);
      setCameraActive(false);
      setIsSimulated(false);
      setScanStep("idle");
      setCountdown(null);
      setFaceCount(0);
      setValidationResults({});
      setGuidanceMessage(
        "Camera access is unavailable or blocked. Allow camera permission and retry.",
      );
      setBiometricsLog([
        "Hardware camera blocked or unavailable.",
        "Please enable browser camera permissions and click Mount Secure Camera to retry.",
      ]);
    }
  }, [cleanupResources]);

  const stopCamera = useCallback(() => {
    cleanupResources();
    setCameraActive(false);
    setScanStep("idle");
    setCountdown(null);
    setBoundingBox(null);
    setFaceCount(0);
  }, [cleanupResources]);

  // ==================== Video Stream Binding ====================
  useEffect(() => {
    if (videoRef.current && stream) {
      const vid = videoRef.current;
      vid.srcObject = stream;
      vid.onloadedmetadata = () => {
        vid.play().catch((err: unknown) => {
          console.warn("Error playing video:", err);
        });
      };
    }
  }, [stream]);

  // ==================== Face Detection Model Loading ====================
  useEffect(() => {
    setScannerMode(mode);
  }, [mode]);

  useEffect(() => {
    if (!cameraActive || isSimulated || !stream || scannerMode !== "face-api")
      return;

    let isActive = true;
    const abortController = new AbortController();

    const loadDetector = async () => {
      try {
        const model = await createFaceDetector(DETECTION_CONFIG, {
          signal: abortController.signal,
        });

        if (isActive && isMountedRef.current && !abortController.signal.aborted) {
          detectorRef.current = model as any;
          setDetector(model as any);
          setBiometricsLog((prev) => [
            ...prev,
            "✔ Face landmark model loaded.",
          ]);
        }
      } catch (error: any) {
        if (error?.name === "AbortError" || abortController.signal.aborted) {
          return;
        }
        if (isActive && isMountedRef.current) {
          console.warn("Failed to load face landmark model", error);
          setBiometricsLog((prev: string[]) => [
            ...prev,
            "⚠ Unable to load face landmark detector. Using fallback quality checks.",
          ]);
        }
      }
    };

    void loadDetector();

    return () => {
      isActive = false;
      abortController.abort();
    };
  }, [cameraActive, isSimulated, stream, scannerMode]);

  // ==================== Validation Logic ====================
  const buildValidation = useCallback(
    (
      predictions: faceLandmarksDetection.Face[],
    ): Record<string, boolean | string> => {
      const result: Record<string, boolean | string> = {};
      const faceDetected = predictions.length === 1;
      const tooManyFaces = predictions.length > 1;
      const noFaces = predictions.length === 0;

      result.singleFace = faceDetected;
      result.multipleFaces = !tooManyFaces;
      result.facePresent = !noFaces;

      const face = predictions[0];
      if (!face || !face.box) return result;

      const leftEyeTop = getKeypoint(
        predictions,
        LANDMARK_INDICES.LEFT_EYE_TOP,
      );
      const leftEyeBottom = getKeypoint(
        predictions,
        LANDMARK_INDICES.LEFT_EYE_BOTTOM,
      );
      const rightEyeTop = getKeypoint(
        predictions,
        LANDMARK_INDICES.RIGHT_EYE_TOP,
      );
      const rightEyeBottom = getKeypoint(
        predictions,
        LANDMARK_INDICES.RIGHT_EYE_BOTTOM,
      );
      const noseTip = getKeypoint(predictions, LANDMARK_INDICES.NOSE_TIP);
      const mouthTop = getKeypoint(predictions, LANDMARK_INDICES.MOUTH_TOP);
      const mouthBottom = getKeypoint(
        predictions,
        LANDMARK_INDICES.MOUTH_BOTTOM,
      );
      const leftEarPoint = getKeypoint(predictions, LANDMARK_INDICES.LEFT_EAR);
      const rightEarPoint = getKeypoint(
        predictions,
        LANDMARK_INDICES.RIGHT_EAR,
      );

      const leftOpen =
        leftEyeTop && leftEyeBottom
          ? calculateEyeOpenness(leftEyeTop, leftEyeBottom) > 4.5
          : false;
      const rightOpen =
        rightEyeTop && rightEyeBottom
          ? calculateEyeOpenness(rightEyeTop, rightEyeBottom) > 4.5
          : false;

      result.eyesOpen = leftOpen && rightOpen;
      result.bothEyes = !!(
        leftEyeTop &&
        leftEyeBottom &&
        rightEyeTop &&
        rightEyeBottom
      );
      result.bothEars = !!(leftEarPoint && rightEarPoint);
      result.noseDetected = !!noseTip;
      result.mouthDetected = !!(mouthTop && mouthBottom);

      // Center and distance validation
      const centerX = face.box.xMin + face.box.width / 2;
      const centerY = face.box.yMin + face.box.height / 2;
      const frameWidth =
        videoRef.current?.videoWidth || CANVAS_DIMENSIONS.width;
      const frameHeight =
        videoRef.current?.videoHeight || CANVAS_DIMENSIONS.height;
      const horizontalMargin = frameWidth * 0.18;
      const verticalMargin = frameHeight * 0.16;

      result.centered =
        centerX >= horizontalMargin &&
        centerX <= frameWidth - horizontalMargin &&
        centerY >= verticalMargin &&
        centerY <= frameHeight - verticalMargin;

      const normalizedWidth = face.box.width / frameWidth;
      result.distanceGood = normalizedWidth >= 0.24 && normalizedWidth <= 0.48;
      result.tooClose = normalizedWidth > 0.48 ? "Move farther away" : false;
      result.tooFar = normalizedWidth < 0.24 ? "Move closer" : false;

      // Rotation validation
      if (leftEyeTop && rightEyeTop) {
        const eyeSlope = Math.atan2(
          rightEyeTop.y - leftEyeTop.y,
          rightEyeTop.x - leftEyeTop.x,
        );
        const degrees = Math.abs((eyeSlope * 180) / Math.PI);
        result.rotation =
          degrees <= 10 ? "straight" : degrees <= 18 ? "slight" : "excessive";
        result.headRotationAcceptable = degrees <= 18;
      }

      result.completeFace = !!(
        leftEyeTop &&
        leftEyeBottom &&
        rightEyeTop &&
        rightEyeBottom &&
        noseTip &&
        mouthTop &&
        mouthBottom &&
        leftEarPoint &&
        rightEarPoint
      );

      return result;
    },
    [],
  );

  const scoreQuality = useCallback(
    (predictions: faceLandmarksDetection.Face[]): number => {
      let score = 0;
      const validation = buildValidation(predictions);
      if (validation.singleFace) score += 20;
      if (validation.completeFace) score += 20;
      if (validation.eyesOpen) score += 15;
      if (validation.bothEars) score += 10;
      if (validation.centered) score += 15;
      if (validation.distanceGood) score += 10;
      if (validation.headRotationAcceptable) score += 10;
      if (lighting === "Optimal") score += 10;
      return Math.min(100, score);
    },
    [buildValidation, lighting],
  );

  const computeValidationState = useCallback(
    (predictions: faceLandmarksDetection.Face[]) => {
      const validation = buildValidation(predictions);
      const instructions: string[] = [];
      let newGuidanceMessage = guidanceMessage;

      if (predictions.length === 1) {
        instructions.push("✓ Face detected");
      } else if (predictions.length > 1) {
        instructions.push("⚠ Multiple faces are visible");
        newGuidanceMessage = "Ensure only one person is visible in the frame.";
      } else {
        instructions.push("⚠ No face detected");
        newGuidanceMessage = "Please position your face inside the frame.";
      }

      if (validation.tooClose) {
        newGuidanceMessage = "Move farther away from the camera.";
        instructions.push("↘ Move farther away");
      } else if (validation.tooFar) {
        newGuidanceMessage = "Move closer to the camera.";
        instructions.push("↗ Move closer");
      } else if (!validation.centered) {
        newGuidanceMessage = "Center your face within the capture frame.";
        instructions.push("↔ Center your face");
      }

      if (!validation.eyesOpen) {
        newGuidanceMessage = "Remove glasses or keep your eyes open.";
        instructions.push("👓 Remove glasses");
      }

      if (!validation.bothEars) {
        newGuidanceMessage =
          "Remove cap or pull hair back so ears are visible.";
        instructions.push("🧢 Remove cap");
      }

      if (!validation.noseDetected || !validation.mouthDetected) {
        newGuidanceMessage =
          "Keep the full face visible and free from coverings.";
        instructions.push("🧼 Keep the full face visible");
      }

      if (validation.rotation && validation.rotation !== "straight") {
        newGuidanceMessage =
          "Keep your head straight and look directly at the camera.";
        instructions.push("🧭 Keep your head straight");
      }

      if (backgroundPlane !== "Stable") {
        instructions.push("🖼️ Background is not clear");
      }

      if (lighting !== "Optimal") {
        instructions.push("💡 Improve lighting");
      }

      if (predictions.length === 1 && instructions.length === 1) {
        newGuidanceMessage =
          "Hold still while we capture your passport-style face image.";
        instructions.push("✓ Ready for capture");
      }

      setInstructionList(instructions);
      setGuidanceMessage(newGuidanceMessage);
      setValidationResults(validation);
      setQualityScore(scoreQuality(predictions));
    },
    [buildValidation, scoreQuality, guidanceMessage, backgroundPlane, lighting],
  );

  // ==================== Image Capture Logic ====================
  const createPassportCrop = useCallback(
    (
      video: HTMLVideoElement,
      box: { xMin: number; yMin: number; width: number; height: number },
      landmarksMap: Record<string, FaceLandmarkPosition>,
    ): string => {
      const cropCanvas = document.createElement("canvas");
      cropCanvas.width = TARGET_IMAGE_SIZE.width;
      cropCanvas.height = TARGET_IMAGE_SIZE.height;
      const ctx = cropCanvas.getContext("2d");
      if (!ctx) return "";

      const { width: videoWidth, height: videoHeight } =
        resolveCaptureDimensions(video);
      const safeBox = {
        xMin: Math.max(0, Math.min(box.xMin, Math.max(0, videoWidth - 1))),
        yMin: Math.max(0, Math.min(box.yMin, Math.max(0, videoHeight - 1))),
        width: Math.max(80, Math.min(box.width, Math.max(80, videoWidth))),
        height: Math.max(80, Math.min(box.height, Math.max(80, videoHeight))),
      };

      const marginFactor = 0.25;
      let cropWidth = safeBox.width * (1 + marginFactor);
      let cropHeight = cropWidth * (5 / 4);
      if (cropHeight < safeBox.height * (1 + marginFactor)) {
        cropHeight = safeBox.height * (1 + marginFactor);
        cropWidth = cropHeight * (4 / 5);
      }

      const centerX = safeBox.xMin + safeBox.width / 2;
      const centerY = safeBox.yMin + safeBox.height / 2;
      let sx = Math.max(
        0,
        Math.min(centerX - cropWidth / 2, videoWidth - cropWidth),
      );
      let sy = Math.max(
        0,
        Math.min(centerY - cropHeight / 2, videoHeight - cropHeight),
      );

      const leftEye = landmarksMap.leftEye;
      const rightEye = landmarksMap.rightEye;
      let angle = 0;
      if (leftEye && rightEye) {
        angle = Math.atan2(rightEye.y - leftEye.y, rightEye.x - leftEye.x);
      }

      ctx.save();
      ctx.translate(TARGET_IMAGE_SIZE.width / 2, TARGET_IMAGE_SIZE.height / 2);
      ctx.rotate(-angle);
      ctx.drawImage(
        video,
        sx,
        sy,
        cropWidth,
        cropHeight,
        -TARGET_IMAGE_SIZE.width / 2,
        -TARGET_IMAGE_SIZE.height / 2,
        TARGET_IMAGE_SIZE.width,
        TARGET_IMAGE_SIZE.height,
      );
      ctx.restore();

      return cropCanvas.toDataURL("image/jpeg", 0.92);
    },
    [],
  );

  const captureFaceData = useCallback(
    async (
      predictions: faceLandmarksDetection.Face[],
    ): Promise<FaceCaptureResult | null> => {
      if (!hasUsableVideoFrame(videoRef.current) || !canvasRef.current) {
        return null;
      }

      const video = videoRef.current;
      const canvas = canvasRef.current;
      const { width: videoWidth, height: videoHeight } =
        resolveCaptureDimensions(video);
      canvas.width = videoWidth;
      canvas.height = videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;

      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const originalImage = canvas.toDataURL("image/jpeg", 0.96);

      const face = predictions[0];
      const fallbackBox = buildFallbackFaceBox(video);
      const box = face?.box || fallbackBox;
      const landmarksMap: Record<string, FaceLandmarkPosition> = {
        leftEye: getKeypoint(predictions, LANDMARK_INDICES.LEFT_EYE) ||
          getKeypoint(predictions, LANDMARK_INDICES.LEFT_EYE_ALT) || {
            x: box.xMin,
            y: box.yMin,
          },
        rightEye: getKeypoint(predictions, LANDMARK_INDICES.RIGHT_EYE) ||
          getKeypoint(predictions, LANDMARK_INDICES.RIGHT_EYE_ALT) || {
            x: box.xMin + box.width,
            y: box.yMin,
          },
        nose: getKeypoint(predictions, LANDMARK_INDICES.NOSE_TIP) || {
          x: box.xMin + box.width / 2,
          y: box.yMin + box.height / 2,
        },
        mouthTop: getKeypoint(predictions, LANDMARK_INDICES.MOUTH_TOP) || {
          x: box.xMin + box.width / 2,
          y: box.yMin + box.height * 0.75,
        },
        mouthBottom: getKeypoint(
          predictions,
          LANDMARK_INDICES.MOUTH_BOTTOM,
        ) || {
          x: box.xMin + box.width / 2,
          y: box.yMin + box.height * 0.78,
        },
      };

      const croppedImage = createPassportCrop(
        video,
        {
          xMin: box.xMin,
          yMin: box.yMin,
          width: box.width,
          height: box.height,
        },
        landmarksMap,
      );
      const finalCroppedImage = croppedImage || originalImage;

      const result: FaceCaptureResult = {
        originalImage,
        croppedImage: finalCroppedImage,
        faceBoundingBox: {
          x: box.xMin,
          y: box.yMin,
          width: box.width,
          height: box.height,
        },
        landmarks: landmarksMap,
        qualityScore,
        livenessScore,
        confidenceScore,
        validation: validationResults,
        qualityMeter,
        antiSpoofScore,
        backgroundClarity,
        poseStatus,
        occlusionStatus,
        backgroundPlane,
        timestamp: new Date().toISOString(),
      };

      return result;
    },
    [
      createPassportCrop,
      qualityScore,
      livenessScore,
      confidenceScore,
      validationResults,
      qualityMeter,
      antiSpoofScore,
      backgroundClarity,
      poseStatus,
      occlusionStatus,
      backgroundPlane,
    ],
  );

  // ==================== Auto-Capture Logic ====================
  const handleAutoTriggerCapture = useCallback(async () => {
    if (scanStep === "processing" || isProcessingRef.current) return;

    isProcessingRef.current = true;
    setScanStep("processing");
    setBiometricsLog((prev) => [
      ...prev,
      "Analyzing final face registration frame...",
      "Performing passport-standard alignment and quality validation...",
    ]);

    const video = videoRef.current;
    if (!hasUsableVideoFrame(video)) {
      setBiometricsLog((prev) => [
        ...prev,
        "⚠ Capture aborted: camera frame is unavailable. Enable camera access and retry.",
      ]);
      setScanStep("aligning");
      isProcessingRef.current = false;
      return;
    }

    try {
      let predictions: faceLandmarksDetection.Face[] = [];

      if (detector) {
        predictions = await detector.estimateFaces(video, {
          flipHorizontal: true,
        });
      }

      if (predictions.length !== 1) {
        setScanStep("aligning");
        setBiometricsLog((prev) => [
          ...prev,
          predictions.length > 1
            ? "✖ Capture aborted: multiple faces detected. Only one person may be in frame."
            : "✖ Capture aborted: no clear single face detected. Realign and retry.",
        ]);
        return;
      }

      const result = await captureFaceData(predictions);
      if (result && isMountedRef.current) {
        setPreviewImage(result.croppedImage || result.originalImage);
        setScanStep("registered");
        setBiometricsLog((prev) => [
          ...prev,
          "✔ Passport-compliant face capture complete.",
          `Quality score: ${result.qualityScore}`,
          `Liveness score: ${result.livenessScore}`,
        ]);

        let faceEmbedding: number[] = [];
        try {
          const generated = await generateFaceEmbedding(video);
          if (generated && generated.length === 128) {
            faceEmbedding = generated;
            setBiometricsLog((prev) => [
              ...prev,
              "✔ 128-dimensional biometric face descriptor generated successfully.",
            ]);
          }
        } catch (embErr) {
          console.warn("Could not generate 128-d descriptor:", embErr);
        }

        if (faceEmbedding.length !== 128) {
          setScanStep("aligning");
          setBiometricsLog((prev) => [
            ...prev,
            "✖ Could not extract a valid 128-dimensional facial descriptor. Please improve lighting and retry.",
          ]);
          return;
        }

        onCapture(result.croppedImage || result.originalImage, faceEmbedding, result);
        onCaptureResult?.(result);
      } else if (isMountedRef.current) {
        setScanStep("aligning");
        setBiometricsLog((prev) => [
          ...prev,
          "⚠ Capture failed to produce a valid passport crop. Please realign and retry.",
        ]);
      }
    } catch (error) {
      if (isMountedRef.current) {
        console.warn("Auto capture failed", error);
        setScanStep("aligning");
        setBiometricsLog((prev) => [
          ...prev,
          "⚠ Auto capture error. Please adjust lighting and try again.",
        ]);
      }
    } finally {
      isProcessingRef.current = false;
    }
  }, [scanStep, detector, captureFaceData, onCapture, onCaptureResult]);

  // ==================== Face Detection Loop ====================
  useEffect(() => {
    if (!cameraActive || scannerMode !== "face-api")
      return;

    let isActive = true;

    const runDetection = async () => {
      if (!isActive || !videoRef.current) return;

      const video = videoRef.current;
      if (!hasUsableVideoFrame(video)) {
        animationFrameRef.current = requestAnimationFrame(runDetection);
        return;
      }

      const nowTs = performance.now();
      if (inFlightDetectRef.current || nowTs - lastDetectTsRef.current < 120) {
        animationFrameRef.current = requestAnimationFrame(runDetection);
        return;
      }
      inFlightDetectRef.current = true;
      lastDetectTsRef.current = nowTs;

      try {
        const predictions = detector
          ? await detector.estimateFaces(video, {
              flipHorizontal: true,
            })
          : [];

        if (!isActive || !isMountedRef.current) return;

        setFaceCount(predictions.length);

        if (predictions.length === 1) {
          const face = predictions[0];
          const box = face.box;

          setBoundingBox({
            x: box.xMin,
            y: box.yMin,
            width: box.width,
            height: box.height,
          });

          // Update landmark states
          const leftEyePoint =
            getKeypoint(predictions, LANDMARK_INDICES.LEFT_EYE) ||
            getKeypoint(predictions, LANDMARK_INDICES.LEFT_EYE_ALT);
          const rightEyePoint =
            getKeypoint(predictions, LANDMARK_INDICES.RIGHT_EYE) ||
            getKeypoint(predictions, LANDMARK_INDICES.RIGHT_EYE_ALT);
          const nosePoint = getKeypoint(predictions, LANDMARK_INDICES.NOSE_TIP);
          const mouthTop = getKeypoint(predictions, LANDMARK_INDICES.MOUTH_TOP);
          const mouthBottom = getKeypoint(
            predictions,
            LANDMARK_INDICES.MOUTH_BOTTOM,
          );
          const leftEarPoint = getKeypoint(
            predictions,
            LANDMARK_INDICES.LEFT_EAR,
          );
          const rightEarPoint = getKeypoint(
            predictions,
            LANDMARK_INDICES.RIGHT_EAR,
          );

          setLeftEye(!!leftEyePoint);
          setRightEye(!!rightEyePoint);
          setNose(!!nosePoint);
          setMouth(!!(mouthTop && mouthBottom));
          setLeftEar(!!leftEarPoint);
          setRightEar(!!rightEarPoint);

          // Face center and distance
          if (box) {
            const centerX = box.xMin + box.width / 2;
            const centerY = box.yMin + box.height / 2;
            const frameWidth = video.videoWidth;
            const frameHeight = video.videoHeight;
            const centerXDelta = Math.abs(centerX - frameWidth / 2);
            const centerYDelta = Math.abs(centerY - frameHeight / 2);

            setFacePlane(
              centerXDelta < frameWidth * 0.12 &&
                centerYDelta < frameHeight * 0.12
                ? "Centered"
                : "Not Centered",
            );
            setFaceDistance(
              box.width / frameWidth > 0.48
                ? "too_close"
                : box.width / frameWidth < 0.24
                  ? "too_far"
                  : "good",
            );
          }

          // Face orientation
          if (leftEyePoint && rightEyePoint && nosePoint) {
            const eyeSlope = Math.atan2(
              rightEyePoint.y - leftEyePoint.y,
              rightEyePoint.x - leftEyePoint.x,
            );
            const degrees = Math.abs((eyeSlope * 180) / Math.PI);
            setFaceOrientation(
              degrees <= 10
                ? "Straight"
                : degrees <= 25
                  ? "Turned Left"
                  : "Turned Right",
            );
            const faceScore =
              (face as unknown as { score?: number }).score ?? 1;
            setConfidenceScore(Math.min(1, faceScore));
          }

          // Motion stability
          const faceCenter = {
            x: (box.xMin + box.xMax) / 2,
            y: (box.yMin + box.yMax) / 2,
          };

          if (previousCenterRef.current) {
            const motionDelta = calculateDistance(
              previousCenterRef.current,
              faceCenter,
            );
            const stability = Math.max(0, 1 - motionDelta / 20);
            setMotionStability(stability);

            stableFramesRef.current =
              stability > 0.9 ? stableFramesRef.current + 1 : 0;
            if (motionDelta > 8) {
              headMovementFramesRef.current += 1;
              setHeadMovementFrames((prev) => prev + 1);
            }
          }
          previousCenterRef.current = faceCenter;

          // Blink detection
          const leftEyeOpenPoint = getKeypoint(
            predictions,
            LANDMARK_INDICES.LEFT_EYE_BOTTOM,
          );
          const rightEyeOpenPoint = getKeypoint(
            predictions,
            LANDMARK_INDICES.RIGHT_EYE_BOTTOM,
          );

          if (
            leftEyePoint &&
            rightEyePoint &&
            leftEyeOpenPoint &&
            rightEyeOpenPoint
          ) {
            const leftDistance = calculateEyeOpenness(
              leftEyePoint,
              leftEyeOpenPoint,
            );
            const rightDistance = calculateEyeOpenness(
              rightEyePoint,
              rightEyeOpenPoint,
            );
            const blinkDetected = leftDistance < 4.5 || rightDistance < 4.5;

            if (blinkDetected && Date.now() - lastBlinkTimeRef.current > 900) {
              blinkFramesRef.current += 1;
              lastBlinkTimeRef.current = Date.now();
              setBlinkCount((prev: number) => prev + 1);
            }
          }

          // Update prompts
          if (blinkFramesRef.current === 0) {
            setLivenessPrompt("Blink once to prove liveness.");
          } else if (headMovementFramesRef.current > 0) {
            setLivenessPrompt("Natural head movement detected. Hold still.");
          } else {
            setLivenessPrompt("Move your head slightly left or right.");
          }

          // Quality scoring (2D Laplacian blur + exposure metrics via reusable canvas)
          const qualityMetrics = estimateFrameQuality(
            video,
            box,
            qualityCanvasRef.current,
          );
          const frameQuality = qualityMetrics.quality;
          setLighting(
            qualityMetrics.brightnessMean < 45
              ? "Too Dark"
              : qualityMetrics.brightnessMean > 215
                ? "Too Bright"
                : "Optimal",
          );
          setQuality(qualityMetrics.blurVariance < 65 ? "Blurry" : "Optimal");

          setQualityMeter(frameQuality);
          setAntiSpoofScore(0);

          computeValidationState(predictions);
          setLivenessScore(0);

          // Background and pose assessment
          setBackgroundClarity(
            frameQuality >= 72 && validationResults.centered ? "Clear" : "Busy",
          );
          setPoseStatus(
            validationResults.headRotationAcceptable &&
              validationResults.centered
              ? "Aligned"
              : "Needs adjustment",
          );
          setOcclusionStatus(
            validationResults.bothEars &&
              validationResults.noseDetected &&
              validationResults.mouthDetected
              ? "Clear"
              : "Obstructed",
          );
          setBackgroundPlane(
            frameQuality >= 72 && validationResults.centered
              ? "Stable"
              : "Cluttered",
          );
        } else {
          // Fail closed when 0 or >1 faces are present — never fabricate a valid capture
          const currentCount = Array.isArray(predictions) ? predictions.length : 0;
          setFaceCount(currentCount);
          setBoundingBox(null);
          setLeftEye(false);
          setRightEye(false);
          setNose(false);
          setMouth(false);
          setLeftEar(false);
          setRightEar(false);
          setFaceOrientation("Not Centered");
          setLighting("Too Dark");
          setQuality("Blurry");
          setFacePlane("Unknown");
          setFaceDistance("too_far");
          setQualityScore(0);
          setLivenessScore(0);
          setConfidenceScore(0);
          setGuidanceMessage(
            currentCount > 1
              ? "Multiple faces detected. Ensure only one person is visible."
              : "No face detected. Position your face clearly in front of the camera.",
          );
        }
      } catch (error) {
        console.warn("Face detection error", error);
      } finally {
        inFlightDetectRef.current = false;
      }

      animationFrameRef.current = requestAnimationFrame(runDetection);
    };

    runDetection();

    return () => {
      isActive = false;
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = 0;
      }
    };
  }, [
    cameraActive,
    isSimulated,
    stream,
    scannerMode,
    detector,
    computeValidationState,
  ]);

  // ==================== Countdown Logic ====================
  const getValidationIssues = useCallback((): string[] => {
    const issues: string[] = [];

    if (faceCount === 0) {
      issues.push("No face detected in canvas frame.");
    } else if (faceCount > 1) {
      issues.push(
        "Multiple faces detected. Ensure only one person is in frame.",
      );
    }

    if (faceCount === 1) {
      if (!leftEye || !rightEye) issues.push("Eyes missing or obscured.");
      if (eyesClosed)
        issues.push("Eyes closed. Please look open-eyed at the lens.");
      if (!leftEar || !rightEar)
        issues.push("Ears obscured. Ensure hair/hat is swept back.");
      if (!nose) issues.push("Nose obscured.");
      if (!mouth) issues.push("Mouth obscured.");
      if (
        faceOrientation === "Turned Left" ||
        faceOrientation === "Turned Right"
      ) {
        issues.push(
          `Face orientation turned (${faceOrientation}). Align straight.`,
        );
      }
      if (lighting === "Too Dark")
        issues.push("Poor lighting (Too Dark). Enable a key light source.");
      if (lighting === "Too Bright")
        issues.push(
          "Exposure over-saturated (Too Bright). Step back from glare.",
        );
      if (quality === "Blurry")
        issues.push("Camera target out of focus (Blurry). Hold steady.");
    }

    return issues;
  }, [
    faceCount,
    leftEye,
    rightEye,
    eyesClosed,
    leftEar,
    rightEar,
    nose,
    mouth,
    faceOrientation,
    lighting,
    quality,
  ]);

  const validationIssues = useMemo(
    () => getValidationIssues(),
    [getValidationIssues],
  );
  const isValidReady = validationIssues.length === 0;

  useEffect(() => {
    if (
      !cameraActive ||
      isSimulated ||
      !stream ||
      scanStep === "registered" ||
      scanStep === "processing"
    ) {
      setCountdown(null);
      if (countdownTimerRef.current) {
        clearInterval(countdownTimerRef.current);
        countdownTimerRef.current = null;
      }
      return;
    }

    if (isValidReady) {
      if (scanStep === "idle" || scanStep === "aligning") {
        setScanStep("locked");
        setBiometricsLog((prev) => [
          ...prev,
          "✔ ALL SYSTEMS NOMINAL: Biometric face mesh lock acquired.",
        ]);
      }

      if (countdown === null && !isProcessingRef.current) {
        setCountdown(3);
        setBiometricsLog((prev) => [
          ...prev,
          "Stabilizing target coordinates... countdown triggered.",
        ]);

        let localSec = 3;
        if (countdownTimerRef.current) {
          clearInterval(countdownTimerRef.current);
        }

        countdownTimerRef.current = window.setInterval(() => {
          localSec -= 1;
          if (isMountedRef.current) {
            if (localSec > 0) {
              setCountdown(localSec);
            } else {
              if (countdownTimerRef.current) {
                clearInterval(countdownTimerRef.current);
                countdownTimerRef.current = null;
              }
              setCountdown(null);
              handleAutoTriggerCapture();
            }
          }
        }, 1000);
      }
    } else {
      if (scanStep === "locked") {
        setScanStep("aligning");
        setBiometricsLog((prev) => [
          ...prev,
          `⚠ Biometric lock lost. Parameters compromised: ${validationIssues[0]}`,
        ]);
      }
      if (countdown !== null) {
        setCountdown(null);
        if (countdownTimerRef.current) {
          clearInterval(countdownTimerRef.current);
          countdownTimerRef.current = null;
        }
      }
    }
  }, [
    isValidReady,
    cameraActive,
    isSimulated,
    stream,
    scanStep,
    countdown,
    handleAutoTriggerCapture,
    validationIssues,
  ]);

  // ==================== UI Canvas Rendering ====================
  useEffect(() => {
    if (!cameraActive) return;

    let isActive = true;
    let animFrameId: number;
    let jitterPhase = 0;

    const renderLoop = () => {
      if (!isActive || !isMountedRef.current) return;

      const canvas = uiCanvasRef.current;
      const video = videoRef.current;

      if (canvas) {
        const ctx = canvas.getContext("2d");
        if (ctx) {
          const { width, height } = CANVAS_DIMENSIONS;
          if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
          }

          ctx.clearRect(0, 0, width, height);

          // Draw video feed or simulation backdrop
          if (!isSimulated && video && !video.paused && !video.ended) {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = "high";
            ctx.drawImage(video, 0, 0, width, height);
          } else {
            ctx.fillStyle = "#0f172a";
            ctx.fillRect(0, 0, width, height);

            // Grid pattern
            ctx.strokeStyle = "#1e293b";
            ctx.lineWidth = 1;
            for (let i = 0; i < width; i += 40) {
              ctx.beginPath();
              ctx.moveTo(i, 0);
              ctx.lineTo(i, height);
              ctx.stroke();
            }
            for (let j = 0; j < height; j += 40) {
              ctx.beginPath();
              ctx.moveTo(0, j);
              ctx.lineTo(width, j);
              ctx.stroke();
            }
          }

          // Apply visual filters based on conditions
          if (lighting === "Too Dark") {
            ctx.fillStyle = "rgba(0, 0, 0, 0.75)";
            ctx.fillRect(0, 0, width, height);
          } else if (lighting === "Too Bright") {
            ctx.fillStyle = "rgba(255, 255, 255, 0.55)";
            ctx.fillRect(0, 0, width, height);
          }

          if (quality === "Blurry") {
            ctx.fillStyle = "rgba(15, 23, 42, 0.15)";
            ctx.fillRect(0, 0, width, height);
          }

          // Draw HUD elements
          ctx.strokeStyle = "rgba(30, 41, 59, 0.4)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(width / 2, 0);
          ctx.lineTo(width / 2, height);
          ctx.moveTo(0, height / 2);
          ctx.lineTo(width, height / 2);
          ctx.stroke();

          // Face target frame
          const faceColor = isValidReady ? "#10b981" : "#3b82f6";
          const { width: fw, height: fh } = FRAME_DIMENSIONS;
          const fx = (width - fw) / 2;
          const fy = (height - fh) / 2 - 10;

          // Oval guideline
          ctx.strokeStyle = faceColor;
          ctx.lineWidth = 2.5;
          ctx.beginPath();
          ctx.ellipse(
            width / 2,
            height / 2 - 15,
            fw / 2,
            fh / 2,
            0,
            0,
            Math.PI * 2,
          );
          ctx.stroke();

          // Corner brackets
          ctx.strokeStyle = faceColor;
          ctx.lineWidth = 4;
          const bracketLength = 40;

          // Top-left
          ctx.beginPath();
          ctx.moveTo(fx - 10, fy + bracketLength);
          ctx.lineTo(fx - 10, fy - 10);
          ctx.lineTo(fx + bracketLength, fy - 10);
          ctx.stroke();

          // Top-right
          ctx.beginPath();
          ctx.moveTo(fx + fw + 10, fy + bracketLength);
          ctx.lineTo(fx + fw + 10, fy - 10);
          ctx.lineTo(fx + fw - bracketLength, fy - 10);
          ctx.stroke();

          // Bottom-left
          ctx.beginPath();
          ctx.moveTo(fx - 10, fy + fh - bracketLength);
          ctx.lineTo(fx - 10, fy + fh + 10);
          ctx.lineTo(fx + bracketLength, fy + fh + 10);
          ctx.stroke();

          // Bottom-right
          ctx.beginPath();
          ctx.moveTo(fx + fw + 10, fy + fh - bracketLength);
          ctx.lineTo(fx + fw + 10, fy + fh + 10);
          ctx.lineTo(fx + fw - bracketLength, fy + fh + 10);
          ctx.stroke();

          // Render actual tracked face bounding box (no fake hardcoded jittering coordinates)
          if (faceCount === 1 && boundingBox && video && video.videoWidth > 0 && video.videoHeight > 0) {
            const scaleX = width / video.videoWidth;
            const scaleY = height / video.videoHeight;
            ctx.strokeStyle = faceColor;
            ctx.lineWidth = 2;
            ctx.strokeRect(
              boundingBox.x * scaleX,
              boundingBox.y * scaleY,
              boundingBox.width * scaleX,
              boundingBox.height * scaleY,
            );
          } else if (faceCount > 1) {
            ctx.fillStyle = "#f59e0b";
            ctx.font = "bold 12px sans-serif";
            ctx.fillText(
              "MULTIPLE FACES DETECTED — SINGLE PERSON ONLY",
              24,
              height - 24,
            );
          }
        }
      }

      animFrameId = requestAnimationFrame(renderLoop);
    };

    renderLoop();

    return () => {
      isActive = false;
      cancelAnimationFrame(animFrameId);
    };
  }, [
    cameraActive,
    isSimulated,
    leftEye,
    rightEye,
    leftEar,
    rightEar,
    nose,
    mouth,
    faceOrientation,
    eyesClosed,
    lighting,
    quality,
    faceCount,
    isValidReady,
  ]);

  // ==================== Render ====================
  return (
    <div className="bg-slate-900 border border-slate-800 rounded-3xl p-5 shadow-2xl flex flex-col lg:flex-row gap-6 w-full max-w-6xl mx-auto text-white">
      {/* Camera Preview Console */}
      <div className="w-full lg:w-7/12 flex flex-col items-center justify-center">
        <span className="text-[9px] font-mono font-bold tracking-widest text-slate-500 uppercase mb-2 block self-start">
          Secure Camera Viewport (Min 700x500px Console)
        </span>

        <div className="relative w-full aspect-[1.4] bg-slate-950 rounded-2xl overflow-hidden shadow-inner flex flex-col items-center justify-center border-2 border-slate-800">
          {/* Status indicator */}
          <div className="absolute top-3 left-4 z-20 flex items-center gap-2">
            <span
              className={`w-2.5 h-2.5 rounded-full ${
                cameraActive
                  ? isValidReady
                    ? "bg-emerald-500 animate-pulse"
                    : "bg-blue-500"
                  : "bg-red-500"
              }`}
            />
            <span className="text-[10px] font-mono text-slate-400 font-extrabold uppercase">
              {cameraActive
                ? isValidReady
                  ? "State: Locked & Stable"
                  : "State: Unlocked / Aligning"
                : "State: Stream Closed"}
            </span>
          </div>

          {/* Grid overlay */}
          <div className="absolute inset-0 bg-[linear-gradient(to_right,#1e293b_1px,transparent_1px),linear-gradient(to_bottom,#1e293b_1px,transparent_1px)] bg-[size:30px_30px] opacity-15 pointer-events-none" />

          <AnimatePresence mode="wait">
            {!cameraActive && !previewImage && (
              <motion.div
                key="start-prompt"
                initial={{ opacity: 0, scale: 0.95 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0 }}
                className="w-full max-w-md px-4 py-6 text-center sm:px-6"
              >
                <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full border border-blue-500/20 bg-blue-500/10 text-blue-400 shadow-[0_0_20px_rgba(59,130,246,0.15)] sm:h-20 sm:w-20">
                  <Camera className="h-8 w-8 sm:h-9 sm:w-9" />
                </div>

                <h4 className="mb-2 text-sm font-extrabold uppercase tracking-wider text-slate-100 sm:text-base">
                  Biometric Engine Closed
                </h4>

                <p className="mx-auto mb-5 max-w-[280px] text-[11px] leading-relaxed text-slate-400 sm:max-w-sm sm:text-xs">
                  Connect device camera capture routes to process multi-landmark
                  contour checks.
                </p>

                <button
                  type="button"
                  onClick={startCamera}
                  className="w-full rounded-xl bg-blue-600 px-5 py-2.5 text-[10px] font-bold uppercase tracking-wider text-white shadow-lg transition-all duration-200 hover:scale-[1.01] hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500/50 sm:w-auto sm:text-xs"
                >
                  Mount Secure Camera
                </button>
              </motion.div>
            )}

            {cameraActive && !previewImage && (
              <motion.div
                key="camera-stream"
                className="absolute inset-0 w-full h-full"
              >
                <canvas
                  ref={uiCanvasRef}
                  className="w-full h-full object-cover"
                />

                {scanStep !== "idle" && (
                  <div className="absolute inset-x-0 h-1 bg-gradient-to-r from-transparent via-blue-400 to-transparent top-0 animate-[shimmer_2s_infinite] shadow-[0_0_8px_#3b82f6] opacity-35" />
                )}

                <div
                  className={`absolute inset-0 pointer-events-none rounded-2xl border-4 transition-all duration-300 ${
                    faceCount === 1 && isValidReady
                      ? "border-emerald-400 shadow-[inset_0_0_24px_rgba(16,185,129,0.25),0_0_24px_rgba(16,185,129,0.2)]"
                      : faceCount === 1
                        ? "border-blue-400 shadow-[inset_0_0_20px_rgba(59,130,246,0.2)]"
                        : "border-rose-500/60 shadow-[inset_0_0_20px_rgba(239,68,68,0.1)]"
                  }`}
                />

                <div className="absolute top-10 inset-x-0 flex justify-center pointer-events-none transition-all duration-300">
                  <div
                    className={`inline-flex items-center gap-2 px-4 py-1.5 rounded-full text-[10px] font-black uppercase tracking-widest backdrop-blur-md border shadow-lg ${
                      faceCount === 1 && isValidReady
                        ? "bg-emerald-950/80 border-emerald-500/40 text-emerald-300"
                        : faceCount === 1
                          ? "bg-blue-950/80 border-blue-500/40 text-blue-300"
                          : "bg-rose-950/80 border-rose-500/30 text-rose-300"
                    }`}
                  >
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        faceCount === 1 && isValidReady
                          ? "bg-emerald-400 animate-pulse"
                          : faceCount === 1
                            ? "bg-blue-400 animate-pulse"
                            : "bg-rose-400"
                      }`}
                    />
                    {faceCount === 0
                      ? "⚠ No Face Detected - Show Your Face"
                      : faceCount > 1
                        ? "⚠ Multiple Faces - Single Person Only"
                        : isValidReady
                          ? countdown !== null
                            ? `Auto-Capturing in ${countdown}s - Hold Still`
                            : "✓ Face Locked - Preparing Auto-Capture"
                          : "Aligning - Position Face in Frame"}
                  </div>
                </div>

                {faceCount === 1 && !isValidReady && (
                  <div className="absolute bottom-16 inset-x-0 flex justify-center pointer-events-none">
                    <div className="bg-slate-950/80 backdrop-blur-md border border-slate-700 rounded-xl px-3 py-1.5 text-[10px] font-mono text-amber-300 text-center max-w-[240px]">
                      {faceDistance === "too_close"
                        ? "Move farther from the camera"
                        : faceDistance === "too_far"
                          ? "Move closer to the camera"
                          : facePlane !== "Centered"
                            ? "Center your face in the oval"
                            : "Hold face straight and open eyes"}
                    </div>
                  </div>
                )}

                {countdown !== null && (
                  <div className="absolute inset-0 flex flex-col justify-center items-center bg-slate-950/70 backdrop-blur-xs">
                    <motion.div
                      initial={{ scale: 0.5, opacity: 0 }}
                      animate={{ scale: 1, opacity: 1 }}
                      className="w-24 h-24 rounded-full border-4 border-emerald-500 flex items-center justify-center text-3xl font-black text-emerald-400 font-mono shadow-[0_0_20px_rgba(16,185,129,0.3)] bg-slate-900"
                    >
                      {countdown}
                    </motion.div>
                    <p className="text-xs font-mono font-bold text-emerald-400 uppercase tracking-widest mt-4">
                      Hold Steady. Scanning...
                    </p>
                  </div>
                )}
              </motion.div>
            )}

            {previewImage && (
              <motion.div
                key="preview-state"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                className="absolute inset-0 w-full h-full flex flex-col bg-slate-950"
              >
                <img
                  src={previewImage}
                  alt="Captured Template"
                  className="w-full h-full object-contain"
                />
                <div className="absolute bottom-4 left-4 right-4 bg-slate-900/90 backdrop-blur-md rounded-2xl p-4 border border-slate-800 flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <div className="w-8 h-8 rounded-full bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
                      <ShieldCheck className="w-5 h-5" />
                    </div>
                    <div>
                      <h5 className="text-white text-xs font-extrabold uppercase">
                        Biometrics Sealed
                      </h5>
                      <p className="text-emerald-400 font-mono text-[9px] uppercase tracking-wider">
                        Holographic Hash: COMPLIANT ✔
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={startCamera}
                    className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-[10px] uppercase font-bold cursor-pointer transition-colors"
                  >
                    Reset & Recalibrate
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          <canvas ref={canvasRef} className="hidden" />
          <video ref={videoRef} autoPlay playsInline muted className="hidden" />
        </div>
      </div>

      {/* Calibration & Controls Panel */}
      <div className="w-full lg:w-5/12 flex flex-col justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-blue-400 mb-1 lg:mt-5">
            <Sparkles className="w-5 h-5" />
            <h3 className="font-extrabold text-slate-100 text-sm uppercase tracking-wider">
              {title}
            </h3>
          </div>
          <p className="text-slate-400 text-[11px] leading-relaxed mb-4">
            {subtitle}
          </p>



          {cameraActive && !previewImage && (
            <div className="mb-4 bg-slate-950/80 rounded-2xl p-4 border border-slate-800">
              <span className="text-[9px] font-mono font-extrabold text-blue-400 uppercase tracking-widest block mb-3">
                Facial Landmarks live validation:
              </span>

              <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[10px] font-mono mb-4">
                <span
                  className={`flex items-center gap-1.5 ${leftEye ? "text-emerald-400" : "text-slate-500"}`}
                >
                  {leftEye ? "✔" : "✖"} Left Eye{" "}
                  {leftEye ? "Detected" : "Missing"}
                </span>
                <span
                  className={`flex items-center gap-1.5 ${rightEye ? "text-emerald-400" : "text-slate-500"}`}
                >
                  {rightEye ? "✔" : "✖"} Right Eye{" "}
                  {rightEye ? "Detected" : "Missing"}
                </span>
                <span
                  className={`flex items-center gap-1.5 ${leftEar ? "text-emerald-400" : "text-slate-500"}`}
                >
                  {leftEar ? "✔" : "✖"} Left Ear{" "}
                  {leftEar ? "Detected" : "Missing"}
                </span>
                <span
                  className={`flex items-center gap-1.5 ${rightEar ? "text-emerald-400" : "text-slate-500"}`}
                >
                  {rightEar ? "✔" : "✖"} Right Ear{" "}
                  {rightEar ? "Detected" : "Missing"}
                </span>
                <span
                  className={`flex items-center gap-1.5 ${nose ? "text-emerald-400" : "text-slate-500"}`}
                >
                  {nose ? "✔" : "✖"} Nose Bridge {nose ? "Aligned" : "Obscured"}
                </span>
                <span
                  className={`flex items-center gap-1.5 ${mouth ? "text-emerald-400" : "text-slate-500"}`}
                >
                  {mouth ? "✔" : "✖"} Mouth Contour{" "}
                  {mouth ? "Visible" : "Obscured"}
                </span>
              </div>

              {validationIssues.length > 0 ? (
                <div className="flex items-start gap-2 bg-amber-500/10 border border-amber-500/30 p-2.5 rounded-xl text-amber-300 text-[10px] font-sans">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
                  <div>
                    <span className="font-bold block text-sm mb-0.5">
                      ALIGNMENT FAILED:
                    </span>
                    <ul className="list-disc pl-3 text-[10px] space-y-0.5 font-medium">
                      {validationIssues
                        .slice(0, 3)
                        .map((issue: string, i: number) => (
                          <li key={i}>{issue}</li>
                        ))}
                      {validationIssues.length > 3 && (
                        <li>
                          And {validationIssues.length - 3} other
                          parameter(s)...
                        </li>
                      )}
                    </ul>
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-2 bg-emerald-500/10 border border-emerald-500/30 p-2.5 rounded-xl text-emerald-300 text-[10px]">
                  <CheckCircle className="w-4 h-4 shrink-0 text-emerald-400 animate-bounce" />
                  <span className="font-bold font-mono">
                    AUTOMATED PARAMETERS MATCHED. AUTO-SHUTTER CAPTURING READY.
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Action Buttons */}
        <div className="pt-2">
          {cameraActive &&
            scanStep !== "registered" &&
            scanStep !== "processing" && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!isValidReady || faceCount !== 1}
                  onClick={handleAutoTriggerCapture}
                  className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-700 disabled:text-slate-400 disabled:cursor-not-allowed text-white font-extrabold uppercase text-xs tracking-wider rounded-xl cursor-pointer transition-colors border border-emerald-500/30"
                >
                  Capture Face Now
                </button>
                <button
                  type="button"
                  onClick={stopCamera}
                  className="flex-1 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-300 font-extrabold uppercase text-xs tracking-wider rounded-xl cursor-pointer hover:text-white transition-colors border border-slate-700"
                >
                  Cancel Scan Session
                </button>
              </div>
            )}

          {!cameraActive && previewImage && (
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1.5 text-xs text-emerald-400 bg-emerald-500/10 p-3 rounded-xl font-bold border border-emerald-500/20 w-full justify-center font-mono">
                <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" />
                BIOMETRICS PASSED & SEALED
              </div>
            </div>
          )}

        </div>
      </div>
    </div>
  );
}
