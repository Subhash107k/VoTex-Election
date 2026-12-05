/**
 * Browser-side UX Capture Quality, Alignment, Pose, Occlusion & Bounding-Box Tracking Engine.
 *
 * TRUST BOUNDARY NOTE (Zone 0 - UNTRUSTED):
 * Metrics produced here exist solely to give voters immediate real-time framing guidance
 * and reduce Failure-to-Acquire (FTA). They are NOT trusted security evidence on the server.
 * All numeric thresholds below are initial uncalibrated hypotheses requiring empirical calibration
 * on authorized real datasets (Correction #4).
 */

export interface FaceBox {
  xMin: number;
  yMin: number;
  width: number;
  height: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface CaptureHypothesisConfig {
  calibrationStatus: "uncalibrated_hypothesis" | "calibrated_verified";
  frameSamplingIntervalMs: number;
  mobileFrameSamplingIntervalMs: number;
  trackerMinIoU: number;
  trackerEmaAlpha: number;
  stableFramesRequired: number;
  minInterOcularPx: number;
  faceWidthRatioMin: number;
  faceWidthRatioMax: number;
  centerToleranceRatio: number;
  maxYawDeg: number;
  maxPitchDeg: number;
  maxRollDeg: number;
  laplacianBlurVarianceMin: number;
  brightnessMeanMin: number;
  brightnessMeanMax: number;
  highlightClipRatioMax: number;
  naturalBlinkDurationMinMs: number;
  naturalBlinkDurationMaxMs: number;
}

export const DEFAULT_CAPTURE_HYPOTHESIS: CaptureHypothesisConfig = {
  calibrationStatus: "uncalibrated_hypothesis",
  frameSamplingIntervalMs: 120,
  mobileFrameSamplingIntervalMs: 180,
  trackerMinIoU: 0.35,
  trackerEmaAlpha: 0.35,
  stableFramesRequired: 3,
  minInterOcularPx: 48,
  faceWidthRatioMin: 0.22,
  faceWidthRatioMax: 0.58,
  centerToleranceRatio: 0.18,
  maxYawDeg: 15,
  maxPitchDeg: 15,
  maxRollDeg: 12,
  laplacianBlurVarianceMin: 65,
  brightnessMeanMin: 45,
  brightnessMeanMax: 215,
  highlightClipRatioMax: 0.12,
  naturalBlinkDurationMinMs: 80,
  naturalBlinkDurationMaxMs: 650,
};

export type CaptureIssueCode =
  | "NO_FACE"
  | "MULTIPLE_FACES"
  | "TOO_FAR"
  | "TOO_CLOSE"
  | "OUTSIDE_FRAME"
  | "POOR_LIGHTING"
  | "HEAD_NOT_STRAIGHT"
  | "BLURRY"
  | "PARTIALLY_COVERED"
  | "OK";

export interface HeadPoseEstimate {
  yawDeg: number; // Negative = turned left, Positive = turned right
  pitchDeg: number; // Negative = tilted up, Positive = tilted down
  rollDeg: number; // Head tilt in degrees
}

export interface ExposureMetrics {
  brightnessMean: number; // 0..255
  underexposedRatio: number; // 0..1
  highlightClipRatio: number; // 0..1
  dynamicRange: number;
}

export interface CaptureQualityAssessment {
  acceptable: boolean;
  issueCode: CaptureIssueCode;
  guidanceMessage: string;
  metrics: {
    faceCount: number;
    blurVariance: number;
    brightnessMean: number;
    highlightClipRatio: number;
    interOcularPx: number;
    faceWidthRatio: number;
    yawDeg: number;
    pitchDeg: number;
    rollDeg: number;
    centered: boolean;
    occluded: boolean;
    iouWithPrevious: number;
    stableFrameCount: number;
    qualityScore: number; // UX capture clarity score only (NOT a liveness percentage)
  };
}

export function computeIoU(a: FaceBox, b: FaceBox): number {
  const ax2 = a.xMin + a.width;
  const ay2 = a.yMin + a.height;
  const bx2 = b.xMin + b.width;
  const by2 = b.yMin + b.height;

  const ix1 = Math.max(a.xMin, b.xMin);
  const iy1 = Math.max(a.yMin, b.yMin);
  const ix2 = Math.min(ax2, bx2);
  const iy2 = Math.min(ay2, by2);

  const interW = Math.max(0, ix2 - ix1);
  const interH = Math.max(0, iy2 - iy1);
  const interArea = interW * interH;
  if (interArea <= 0) return 0;

  const unionArea = a.width * a.height + b.width * b.height - interArea;
  return unionArea > 0 ? interArea / unionArea : 0;
}

/**
 * Continuous cross-frame face bounding-box tracker with EMA smoothing and
 * abrupt subject-switch detection.
 */
export class FaceBoxTracker {
  private smoothedBox: FaceBox | null = null;
  private stableFrames = 0;
  private lastIoU = 0;
  private readonly minIoU: number;
  private readonly emaAlpha: number;

  constructor(
    minIoU: number = DEFAULT_CAPTURE_HYPOTHESIS.trackerMinIoU,
    emaAlpha: number = DEFAULT_CAPTURE_HYPOTHESIS.trackerEmaAlpha,
  ) {
    this.minIoU = minIoU;
    this.emaAlpha = emaAlpha;
  }

  reset(): void {
    this.smoothedBox = null;
    this.stableFrames = 0;
    this.lastIoU = 0;
  }

  update(rawBox: FaceBox | null): {
    smoothedBox: FaceBox | null;
    iou: number;
    stableFrames: number;
    trackSwitched: boolean;
  } {
    if (!rawBox || rawBox.width <= 0 || rawBox.height <= 0) {
      this.reset();
      return { smoothedBox: null, iou: 0, stableFrames: 0, trackSwitched: false };
    }

    if (!this.smoothedBox) {
      this.smoothedBox = { ...rawBox };
      this.stableFrames = 1;
      this.lastIoU = 1;
      return {
        smoothedBox: { ...this.smoothedBox },
        iou: 1,
        stableFrames: 1,
        trackSwitched: false,
      };
    }

    const iou = computeIoU(this.smoothedBox, rawBox);
    this.lastIoU = iou;

    if (iou < this.minIoU) {
      // Abrupt jump or face swap -> reset stability count immediately
      this.smoothedBox = { ...rawBox };
      this.stableFrames = 1;
      return {
        smoothedBox: { ...this.smoothedBox },
        iou,
        stableFrames: 1,
        trackSwitched: true,
      };
    }

    const a = this.emaAlpha;
    this.smoothedBox = {
      xMin: a * rawBox.xMin + (1 - a) * this.smoothedBox.xMin,
      yMin: a * rawBox.yMin + (1 - a) * this.smoothedBox.yMin,
      width: a * rawBox.width + (1 - a) * this.smoothedBox.width,
      height: a * rawBox.height + (1 - a) * this.smoothedBox.height,
    };
    this.stableFrames += 1;

    return {
      smoothedBox: { ...this.smoothedBox },
      iou,
      stableFrames: this.stableFrames,
      trackSwitched: false,
    };
  }

  getStableFrames(): number {
    return this.stableFrames;
  }

  getLastIoU(): number {
    return this.lastIoU;
  }
}

/**
 * Computes genuine 2D discrete Laplacian variance on grayscale luminance from RGBA pixels.
 * Sharp, in-focus faces exhibit high Laplacian variance; blurred/defocused faces exhibit low variance.
 */
export function computeLaplacianBlurVariance(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): number {
  if (width < 3 || height < 3 || rgba.length < width * height * 4) return 0;

  const gray = new Float32Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
  }

  let sum = 0;
  let sumSq = 0;
  let count = 0;

  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      const lap =
        gray[idx - width] +
        gray[idx + width] +
        gray[idx - 1] +
        gray[idx + 1] -
        4 * gray[idx];
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }

  if (count === 0) return 0;
  const mean = sum / count;
  return Number(Math.max(0, sumSq / count - mean * mean).toFixed(2));
}

export function computeExposureMetrics(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): ExposureMetrics {
  const totalPixels = width * height;
  if (totalPixels === 0 || rgba.length < totalPixels * 4) {
    return {
      brightnessMean: 0,
      underexposedRatio: 1,
      highlightClipRatio: 0,
      dynamicRange: 0,
    };
  }

  let sum = 0;
  let darkCount = 0;
  let brightCount = 0;
  let minLum = 255;
  let maxLum = 0;

  for (let i = 0; i < totalPixels * 4; i += 4) {
    const lum = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
    sum += lum;
    if (lum < 25) darkCount++;
    if (lum > 245) brightCount++;
    if (lum < minLum) minLum = lum;
    if (lum > maxLum) maxLum = lum;
  }

  return {
    brightnessMean: Number((sum / totalPixels).toFixed(2)),
    underexposedRatio: Number((darkCount / totalPixels).toFixed(4)),
    highlightClipRatio: Number((brightCount / totalPixels).toFixed(4)),
    dynamicRange: Number((maxLum - minLum).toFixed(2)),
  };
}

export function estimateHeadPose(landmarks: {
  leftEye: Point2D | null;
  rightEye: Point2D | null;
  nose: Point2D | null;
  mouthCenter: Point2D | null;
}): HeadPoseEstimate {
  const { leftEye, rightEye, nose, mouthCenter } = landmarks;
  if (!leftEye || !rightEye || !nose) {
    return { yawDeg: 0, pitchDeg: 0, rollDeg: 0 };
  }

  const dx = rightEye.x - leftEye.x;
  const dy = rightEye.y - leftEye.y;
  const interOcular = Math.max(1, Math.hypot(dx, dy));
  const rollDeg = Number(((Math.atan2(dy, dx) * 180) / Math.PI).toFixed(2));

  const eyeMidX = (leftEye.x + rightEye.x) / 2;
  const eyeMidY = (leftEye.y + rightEye.y) / 2;
  const normalizedYawOffset = (nose.x - eyeMidX) / interOcular;
  // Approximate yaw angle in degrees from horizontal nose asymmetry
  const yawDeg = Number((Math.max(-60, Math.min(60, normalizedYawOffset * 90))).toFixed(2));

  let pitchDeg = 0;
  if (mouthCenter) {
    const eyeToMouth = Math.max(1, mouthCenter.y - eyeMidY);
    const noseRatio = (nose.y - eyeMidY) / eyeToMouth;
    // Neutral frontal face typically places nose tip near 0.55 of eye-to-mouth vertical span
    pitchDeg = Number(
      Math.max(-45, Math.min(45, (noseRatio - 0.55) * 90)).toFixed(2),
    );
  }

  return { yawDeg, pitchDeg, rollDeg };
}

/**
 * Reusable offscreen canvas avoiding per-frame DOM allocations.
 */
export class ReusableQualityCanvas {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private readonly size: number;

  constructor(size = 128) {
    this.size = size;
  }

  extractFaceCropPixels(
    video: HTMLVideoElement,
    box: FaceBox,
  ): { rgba: Uint8ClampedArray; width: number; height: number } | null {
    if (typeof document === "undefined") return null;
    if (!this.canvas) {
      this.canvas = document.createElement("canvas");
      this.canvas.width = this.size;
      this.canvas.height = this.size;
      this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
    }
    if (!this.ctx || !video.videoWidth || !video.videoHeight) return null;

    const sx = Math.max(0, box.xMin);
    const sy = Math.max(0, box.yMin);
    const sw = Math.max(1, Math.min(video.videoWidth - sx, box.width));
    const sh = Math.max(1, Math.min(video.videoHeight - sy, box.height));

    this.ctx.clearRect(0, 0, this.size, this.size);
    this.ctx.drawImage(video, sx, sy, sw, sh, 0, 0, this.size, this.size);
    const imageData = this.ctx.getImageData(0, 0, this.size, this.size);
    return { rgba: imageData.data, width: this.size, height: this.size };
  }

  dispose(): void {
    if (this.canvas) {
      this.canvas.width = 0;
      this.canvas.height = 0;
    }
    this.canvas = null;
    this.ctx = null;
  }
}

export function evaluateCaptureFrame(params: {
  faceCount: number;
  box: FaceBox | null;
  frameWidth: number;
  frameHeight: number;
  landmarks: {
    leftEye: Point2D | null;
    rightEye: Point2D | null;
    nose: Point2D | null;
    mouthCenter: Point2D | null;
  };
  cropPixels?: { rgba: Uint8ClampedArray | Uint8Array; width: number; height: number } | null;
  iouWithPrevious?: number;
  stableFrameCount?: number;
  config?: CaptureHypothesisConfig;
  allowHeadTurn?: boolean; // True during active yaw/pitch challenge steps
}): CaptureQualityAssessment {
  const cfg = params.config || DEFAULT_CAPTURE_HYPOTHESIS;
  const zeroMetrics = {
    faceCount: params.faceCount,
    blurVariance: 0,
    brightnessMean: 0,
    highlightClipRatio: 0,
    interOcularPx: 0,
    faceWidthRatio: 0,
    yawDeg: 0,
    pitchDeg: 0,
    rollDeg: 0,
    centered: false,
    occluded: false,
    iouWithPrevious: params.iouWithPrevious ?? 0,
    stableFrameCount: params.stableFrameCount ?? 0,
    qualityScore: 0,
  };

  if (params.faceCount === 0 || !params.box) {
    return {
      acceptable: false,
      issueCode: "NO_FACE",
      guidanceMessage: "Face not detected.",
      metrics: zeroMetrics,
    };
  }

  if (params.faceCount > 1) {
    return {
      acceptable: false,
      issueCode: "MULTIPLE_FACES",
      guidanceMessage: "Multiple faces detected.",
      metrics: zeroMetrics,
    };
  }

  const box = params.box;
  const fw = Math.max(1, params.frameWidth);
  const fh = Math.max(1, params.frameHeight);
  const faceWidthRatio = Number((box.width / fw).toFixed(4));
  const centerX = (box.xMin + box.width / 2) / fw;
  const centerY = (box.yMin + box.height / 2) / fh;
  const centered =
    Math.abs(centerX - 0.5) <= cfg.centerToleranceRatio &&
    Math.abs(centerY - 0.5) <= cfg.centerToleranceRatio &&
    box.xMin >= 4 &&
    box.yMin >= 4 &&
    box.xMin + box.width <= fw - 4 &&
    box.yMin + box.height <= fh - 4;

  const interOcularPx =
    params.landmarks.leftEye && params.landmarks.rightEye
      ? Number(
          Math.hypot(
            params.landmarks.rightEye.x - params.landmarks.leftEye.x,
            params.landmarks.rightEye.y - params.landmarks.leftEye.y,
          ).toFixed(2),
        )
      : 0;

  const pose = estimateHeadPose(params.landmarks);
  const blurVariance = params.cropPixels
    ? computeLaplacianBlurVariance(
        params.cropPixels.rgba,
        params.cropPixels.width,
        params.cropPixels.height,
      )
    : cfg.laplacianBlurVarianceMin;
  const exposure = params.cropPixels
    ? computeExposureMetrics(
        params.cropPixels.rgba,
        params.cropPixels.width,
        params.cropPixels.height,
      )
    : {
        brightnessMean: 128,
        underexposedRatio: 0,
        highlightClipRatio: 0,
        dynamicRange: 120,
      };

  // Landmark visibility + uniform lower-face covering check
  const missingCoreLandmark =
    !params.landmarks.leftEye ||
    !params.landmarks.rightEye ||
    !params.landmarks.nose ||
    !params.landmarks.mouthCenter;

  let lowerFaceFlatCover = false;
  if (params.cropPixels && params.cropPixels.height >= 16) {
    const halfOffset = Math.floor(params.cropPixels.height * 0.58) * params.cropPixels.width * 4;
    const lowerSlice = params.cropPixels.rgba.subarray(halfOffset);
    const lowerRows = params.cropPixels.height - Math.floor(params.cropPixels.height * 0.58);
    const lowerBlur = computeLaplacianBlurVariance(
      lowerSlice,
      params.cropPixels.width,
      lowerRows,
    );
    // If upper face is sharp (> 90) while lower face is completely uniform (< 4), flag possible mask/hand occlusion
    if (blurVariance > 90 && lowerBlur < 4) {
      lowerFaceFlatCover = true;
    }
  }
  const occluded = missingCoreLandmark || lowerFaceFlatCover;

  const lightingOk =
    exposure.brightnessMean >= cfg.brightnessMeanMin &&
    exposure.brightnessMean <= cfg.brightnessMeanMax &&
    exposure.highlightClipRatio <= cfg.highlightClipRatioMax;
  const blurOk = blurVariance >= cfg.laplacianBlurVarianceMin;
  const poseOk =
    Boolean(params.allowHeadTurn) ||
    (Math.abs(pose.yawDeg) <= cfg.maxYawDeg &&
      Math.abs(pose.pitchDeg) <= cfg.maxPitchDeg &&
      Math.abs(pose.rollDeg) <= cfg.maxRollDeg);
  const distanceTooFar =
    faceWidthRatio < cfg.faceWidthRatioMin ||
    (interOcularPx > 0 && interOcularPx < cfg.minInterOcularPx);
  const distanceTooClose = faceWidthRatio > cfg.faceWidthRatioMax;

  // Clarity-only UX score (never used as security or liveness proof)
  const qualityScore = Math.round(
    (centered ? 20 : 0) +
      (!distanceTooFar && !distanceTooClose ? 20 : 0) +
      (lightingOk ? 20 : 0) +
      (blurOk ? 20 : 0) +
      (poseOk ? 10 : 0) +
      (!occluded ? 10 : 0),
  );

  const metrics = {
    faceCount: 1,
    blurVariance,
    brightnessMean: exposure.brightnessMean,
    highlightClipRatio: exposure.highlightClipRatio,
    interOcularPx,
    faceWidthRatio,
    yawDeg: pose.yawDeg,
    pitchDeg: pose.pitchDeg,
    rollDeg: pose.rollDeg,
    centered,
    occluded,
    iouWithPrevious: Number((params.iouWithPrevious ?? 1).toFixed(3)),
    stableFrameCount: params.stableFrameCount ?? 1,
    qualityScore,
  };

  if (occluded) {
    return {
      acceptable: false,
      issueCode: "PARTIALLY_COVERED",
      guidanceMessage: "Face partially covered.",
      metrics,
    };
  }
  if (distanceTooFar) {
    return {
      acceptable: false,
      issueCode: "TOO_FAR",
      guidanceMessage: "Move closer.",
      metrics,
    };
  }
  if (distanceTooClose) {
    return {
      acceptable: false,
      issueCode: "TOO_CLOSE",
      guidanceMessage: "Move farther away.",
      metrics,
    };
  }
  if (!centered) {
    return {
      acceptable: false,
      issueCode: "OUTSIDE_FRAME",
      guidanceMessage: "Face is outside the capture area.",
      metrics,
    };
  }
  if (!lightingOk) {
    return {
      acceptable: false,
      issueCode: "POOR_LIGHTING",
      guidanceMessage: "Improve lighting.",
      metrics,
    };
  }
  if (!poseOk) {
    return {
      acceptable: false,
      issueCode: "HEAD_NOT_STRAIGHT",
      guidanceMessage: "Hold your head straight.",
      metrics,
    };
  }
  if (!blurOk) {
    return {
      acceptable: false,
      issueCode: "BLURRY",
      guidanceMessage: "Image is blurry.",
      metrics,
    };
  }

  return {
    acceptable: true,
    issueCode: "OK",
    guidanceMessage: "Capture quality acceptable.",
    metrics,
  };
}
