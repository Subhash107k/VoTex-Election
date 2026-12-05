import { describe, it, expect } from "vitest";
import {
  computeExposureMetrics,
  computeIoU,
  computeLaplacianBlurVariance,
  DEFAULT_CAPTURE_HYPOTHESIS,
  estimateHeadPose,
  evaluateCaptureFrame,
  FaceBoxTracker,
} from "../../src/services/faceQuality.js";

function makeSharpRgba(width: number, height: number): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      // High-contrast grid pattern (simulates crisp facial edges/features)
      const val = ((Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0) ? 185 : 85;
      rgba[idx] = val;
      rgba[idx + 1] = val;
      rgba[idx + 2] = val;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

function makeFlatOrBlurredRgba(
  width: number,
  height: number,
  baseLum: number,
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      // Very smooth low-frequency gradient (simulates heavy defocus blur)
      const val = Math.max(0, Math.min(255, Math.round(baseLum + Math.sin(x / 40) * 4)));
      rgba[idx] = val;
      rgba[idx + 1] = val;
      rgba[idx + 2] = val;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

/**
 * Milestone M5 Synthetic Unit Test Suite
 * Tests real-time face quality math (2D Laplacian blur, exposure/clipping, yaw/pitch/roll pose,
 * occlusion heuristics, IoU tracking & face-swap reset, and all Phase 2 user guidance states).
 * (Synthetic software tests — NOT real biometric dataset accuracy evidence.)
 */
describe("M5 — Real-Time Capture Quality, Tracking & User Guidance Engine", () => {
  const frameW = 640;
  const frameH = 480;
  const centeredBox = { xMin: 210, yMin: 110, width: 220, height: 260 };
  const neutralLandmarks = {
    leftEye: { x: 275, y: 205 },
    rightEye: { x: 365, y: 205 },
    nose: { x: 320, y: 255 },
    mouthCenter: { x: 320, y: 296 },
  };
  const sharpCrop = { rgba: makeSharpRgba(64, 64), width: 64, height: 64 };

  it("distinguishes sharp vs blurred frames via 2D discrete Laplacian variance", () => {
    const sharpVar = computeLaplacianBlurVariance(sharpCrop.rgba, 64, 64);
    const blurryRgba = makeFlatOrBlurredRgba(64, 64, 130);
    const blurryVar = computeLaplacianBlurVariance(blurryRgba, 64, 64);

    expect(sharpVar).toBeGreaterThan(DEFAULT_CAPTURE_HYPOTHESIS.laplacianBlurVarianceMin);
    expect(blurryVar).toBeLessThan(10);
  });

  it("detects dark, optimal, and overexposed highlight-clipped lighting", () => {
    const dark = computeExposureMetrics(makeFlatOrBlurredRgba(32, 32, 18), 32, 32);
    const bright = computeExposureMetrics(makeFlatOrBlurredRgba(32, 32, 250), 32, 32);
    const good = computeExposureMetrics(sharpCrop.rgba, 64, 64);

    expect(dark.brightnessMean).toBeLessThan(DEFAULT_CAPTURE_HYPOTHESIS.brightnessMeanMin);
    expect(bright.highlightClipRatio).toBeGreaterThan(0.5);
    expect(good.brightnessMean).toBeGreaterThan(DEFAULT_CAPTURE_HYPOTHESIS.brightnessMeanMin);
    expect(good.brightnessMean).toBeLessThan(DEFAULT_CAPTURE_HYPOTHESIS.brightnessMeanMax);
  });

  it("estimates yaw, pitch, and roll head pose accurately from facial landmarks", () => {
    const neutral = estimateHeadPose(neutralLandmarks);
    expect(Math.abs(neutral.yawDeg)).toBeLessThan(5);
    expect(Math.abs(neutral.rollDeg)).toBeLessThan(5);

    const yawedLeft = estimateHeadPose({
      ...neutralLandmarks,
      nose: { x: 285, y: 255 },
    });
    expect(Math.abs(yawedLeft.yawDeg)).toBeGreaterThan(20);

    const tiltedRoll = estimateHeadPose({
      ...neutralLandmarks,
      rightEye: { x: 365, y: 245 },
    });
    expect(Math.abs(tiltedRoll.rollDeg)).toBeGreaterThan(20);
  });

  it("smooths bounding boxes across frames and resets stability on abrupt face swap (low IoU)", () => {
    const tracker = new FaceBoxTracker(0.35, 0.35);
    const r1 = tracker.update(centeredBox);
    expect(r1.stableFrames).toBe(1);

    const r2 = tracker.update({ ...centeredBox, xMin: centeredBox.xMin + 4 });
    expect(r2.stableFrames).toBe(2);
    expect(r2.trackSwitched).toBe(false);
    expect(r2.iou).toBeGreaterThan(0.9);

    // Abrupt jump to opposite corner -> low IoU -> trackSwitched & reset to 1
    const rSwap = tracker.update({ xMin: 10, yMin: 10, width: 140, height: 140 });
    expect(rSwap.trackSwitched).toBe(true);
    expect(rSwap.stableFrames).toBe(1);
    expect(computeIoU(centeredBox, { xMin: 10, yMin: 10, width: 140, height: 140 })).toBe(0);
  });

  it("produces accurate Phase 2 guidance for every required capture condition", () => {
    // 1. No face
    expect(
      evaluateCaptureFrame({
        faceCount: 0,
        box: null,
        frameWidth: frameW,
        frameHeight: frameH,
        landmarks: neutralLandmarks,
      }).guidanceMessage,
    ).toBe("Face not detected.");

    // 2. Multiple faces
    expect(
      evaluateCaptureFrame({
        faceCount: 2,
        box: centeredBox,
        frameWidth: frameW,
        frameHeight: frameH,
        landmarks: neutralLandmarks,
      }).guidanceMessage,
    ).toBe("Multiple faces detected.");

    // 3. Too far
    expect(
      evaluateCaptureFrame({
        faceCount: 1,
        box: { xMin: 280, yMin: 200, width: 80, height: 90 },
        frameWidth: frameW,
        frameHeight: frameH,
        landmarks: neutralLandmarks,
        cropPixels: sharpCrop,
      }).guidanceMessage,
    ).toBe("Move closer.");

    // 4. Too close
    expect(
      evaluateCaptureFrame({
        faceCount: 1,
        box: { xMin: 60, yMin: 20, width: 460, height: 440 },
        frameWidth: frameW,
        frameHeight: frameH,
        landmarks: neutralLandmarks,
        cropPixels: sharpCrop,
      }).guidanceMessage,
    ).toBe("Move farther away.");

    // 5. Outside capture area
    expect(
      evaluateCaptureFrame({
        faceCount: 1,
        box: { xMin: 2, yMin: 110, width: 220, height: 260 },
        frameWidth: frameW,
        frameHeight: frameH,
        landmarks: neutralLandmarks,
        cropPixels: sharpCrop,
      }).guidanceMessage,
    ).toBe("Face is outside the capture area.");

    // 6. Poor lighting
    expect(
      evaluateCaptureFrame({
        faceCount: 1,
        box: centeredBox,
        frameWidth: frameW,
        frameHeight: frameH,
        landmarks: neutralLandmarks,
        cropPixels: { rgba: makeFlatOrBlurredRgba(64, 64, 15), width: 64, height: 64 },
      }).guidanceMessage,
    ).toBe("Improve lighting.");

    // 7. Head not straight
    expect(
      evaluateCaptureFrame({
        faceCount: 1,
        box: centeredBox,
        frameWidth: frameW,
        frameHeight: frameH,
        landmarks: { ...neutralLandmarks, nose: { x: 280, y: 255 } },
        cropPixels: sharpCrop,
      }).guidanceMessage,
    ).toBe("Hold your head straight.");

    // 8. Blurry image
    expect(
      evaluateCaptureFrame({
        faceCount: 1,
        box: centeredBox,
        frameWidth: frameW,
        frameHeight: frameH,
        landmarks: neutralLandmarks,
        cropPixels: { rgba: makeFlatOrBlurredRgba(64, 64, 128), width: 64, height: 64 },
      }).guidanceMessage,
    ).toBe("Image is blurry.");

    // 9. Partially covered (missing mouth landmark)
    expect(
      evaluateCaptureFrame({
        faceCount: 1,
        box: centeredBox,
        frameWidth: frameW,
        frameHeight: frameH,
        landmarks: { ...neutralLandmarks, mouthCenter: null },
        cropPixels: sharpCrop,
      }).guidanceMessage,
    ).toBe("Face partially covered.");

    // 10. Acceptable capture
    const ok = evaluateCaptureFrame({
      faceCount: 1,
      box: centeredBox,
      frameWidth: frameW,
      frameHeight: frameH,
      landmarks: neutralLandmarks,
      cropPixels: sharpCrop,
    });
    expect(ok.acceptable).toBe(true);
    expect(ok.guidanceMessage).toBe("Capture quality acceptable.");
  });
});
