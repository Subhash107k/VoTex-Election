// ============================================
// TensorFlow & Face-API Lazy Module Loader
// On-demand, deduplicated, cached & cancellable
// ============================================

import { registerBiometricCleanup } from "../utils/biometricCleanup";

// Types
export interface FaceDetectionConfig {
  maxFaces?: number;
  minDetectionConfidence?: number;
  runtime?: "tfjs" | "mediapipe" | "auto";
  backend?: "webgl" | "wasm" | "cpu";
  modelType?: "short" | "full" | "lite";
  enableTracking?: boolean;
  refineLandmarks?: boolean;
}

export interface LoadOptions {
  signal?: AbortSignal;
}

export interface DetectedFace {
  box: {
    xMin: number;
    yMin: number;
    xMax: number;
    yMax: number;
    width: number;
    height: number;
  };
  keypoints: Array<{
    x: number;
    y: number;
    z?: number;
    name?: string;
    visibility?: number;
  }>;
  mesh?: number[][];
  annotations?: Record<string, number[][]>;
  faceInViewConfidence?: number;
  trackingId?: number;
}

export interface FaceDetector {
  estimateFaces: (
    input:
      | HTMLImageElement
      | HTMLVideoElement
      | HTMLCanvasElement
      | ImageData
      | { data: Uint8Array; width: number; height: number },
    config?: FaceDetectionConfig,
  ) => Promise<DetectedFace[]>;
  dispose: () => Promise<void>;
  getModelInfo: () => {
    modelName: string;
    inputSize: number;
    description: string;
  };
}

export interface TensorflowFaceModules {
  tf: {
    setBackend: (backend: string) => Promise<void>;
    ready: () => Promise<void>;
    getBackend: () => string;
    memory: () => { numTensors: number; numBytes: number };
    dispose: (tensor: any) => void;
    disposeVariables?: () => void;
    tidy: <T>(fn: () => T) => T;
    version: string;
  };
  faceLandmarksDetection: {
    SupportedModels: {
      MediaPipeFaceMesh: string;
    };
    createDetector: (
      modelName: string,
      config?: Record<string, unknown>,
    ) => Promise<FaceDetector>;
  };
}

interface ModuleCache {
  modules: TensorflowFaceModules | null;
  detector: FaceDetector | null;
  detectorKey: string | null;
  lastAccess: number;
  isLoading: boolean;
  error: Error | null;
  retryCount: number;
}

const CONFIG = {
  MAX_RETRIES: 3,
  RETRY_DELAY: 1500,
  CACHE_TTL: 30 * 60 * 1000, // 30 minutes
  MODEL_TYPE: "short" as const,
  DETECTION_CONFIDENCE: 0.5,
  MAX_FACES: 1,
  LOAD_TIMEOUT: 15000,
};

let tensorflowFaceModulesPromise: Promise<TensorflowFaceModules> | null = null;
let detectorCreatePromise: Promise<FaceDetector> | null = null;
let cachedFaceApiModule: typeof import("@vladmandic/face-api") | null = null;
let faceApiModulePromise: Promise<typeof import("@vladmandic/face-api")> | null = null;
let faceApiLoadedPromise: Promise<void> | null = null;
let faceApiModelsReady = false;
let ssdModelPromise: Promise<void> | null = null;
let faceRecognitionInitPromise: Promise<void> | null = null;

const moduleCache: ModuleCache = {
  modules: null,
  detector: null,
  detectorKey: null,
  lastAccess: 0,
  isLoading: false,
  error: null,
  retryCount: 0,
};

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("Biometric model load aborted.", "AbortError");
  }
  const err = new Error("Biometric model load aborted.");
  err.name = "AbortError";
  return err;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

// Offline fallback implementations
const createOfflineFaceDetector = (): FaceDetector => ({
  estimateFaces: async () => [],
  dispose: async () => undefined,
  getModelInfo: () => ({
    modelName: "offline-fallback",
    inputSize: 0,
    description: "Offline fallback detector - no face detection available",
  }),
});

const createOfflineTensorflowModules = (): TensorflowFaceModules => ({
  tf: {
    setBackend: async () => undefined,
    ready: async () => undefined,
    getBackend: () => "offline",
    memory: () => ({ numTensors: 0, numBytes: 0 }),
    dispose: () => undefined,
    tidy: <T>(fn: () => T) => fn(),
    version: "offline-fallback",
  },
  faceLandmarksDetection: {
    SupportedModels: {
      MediaPipeFaceMesh: "MediaPipeFaceMesh",
    },
    createDetector: async () => createOfflineFaceDetector(),
  },
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const isCacheValid = (): boolean => {
  return Date.now() - moduleCache.lastAccess < CONFIG.CACHE_TTL;
};

const clearModuleCache = (): void => {
  moduleCache.modules = null;
  moduleCache.detector = null;
  moduleCache.detectorKey = null;
  moduleCache.error = null;
  moduleCache.isLoading = false;
  tensorflowFaceModulesPromise = null;
  detectorCreatePromise = null;
};

const detectBrowserSupport = (): {
  webgpu: boolean;
  webgl: boolean;
  wasm: boolean;
  webworker: boolean;
} => {
  if (typeof document === "undefined") {
    return { webgpu: false, webgl: false, wasm: false, webworker: false };
  }
  const canvas = document.createElement("canvas");
  const gl =
    canvas.getContext("webgl2") ||
    canvas.getContext("webgl") ||
    canvas.getContext("experimental-webgl");

  // Explicitly release temporary detection WebGL context to avoid context leaks
  if (gl && "getExtension" in gl) {
    try {
      (gl as WebGLRenderingContext).getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      // ignore
    }
  }

  return {
    webgpu: typeof navigator !== "undefined" && "gpu" in navigator,
    webgl: !!gl,
    wasm:
      typeof WebAssembly === "object" &&
      typeof WebAssembly.instantiate === "function",
    webworker: typeof Worker !== "undefined",
  };
};

const getOptimalBackend = (): string => {
  const support = detectBrowserSupport();
  if (support.webgl) return "webgl";
  if (support.wasm) return "wasm";
  return "cpu";
};

const importWithTimeout = async <T>(
  importPromise: Promise<T>,
  timeoutMs: number,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Import timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([importPromise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

// Main loading functions (parallel dynamic imports — loaded strictly on-demand)
async function loadRealModules(): Promise<TensorflowFaceModules> {
  try {
    const [tf, _webglResult, faceLandmarksDetection] = await Promise.all([
      importWithTimeout(import("@tensorflow/tfjs-core"), CONFIG.LOAD_TIMEOUT),
      importWithTimeout(
        import("@tensorflow/tfjs-backend-webgl"),
        CONFIG.LOAD_TIMEOUT,
      ).catch(() => null),
      importWithTimeout(
        import("@tensorflow-models/face-landmarks-detection"),
        CONFIG.LOAD_TIMEOUT,
      ),
    ]);

    try {
      if ((tf as any).ENV) (tf as any).ENV.set("DEBUG", false);
      if (typeof (tf as any).setLogLevel === "function") (tf as any).setLogLevel(2);
    } catch {
      // Ignore optional TFJS env flags
    }

    const supportedBackend = getOptimalBackend();
    if (tf.getBackend() !== supportedBackend) {
      try {
        await tf.setBackend(supportedBackend);
      } catch {
        // Fallback to active default backend
      }
    }
    await tf.ready();

    return {
      tf: {
        setBackend: async (backend: string) => {
          if (tf.getBackend() !== backend) {
            try {
              await tf.setBackend(backend);
            } catch {
              // Backend already set
            }
          }
        },
        ready: () => tf.ready(),
        getBackend: () => tf.getBackend(),
        memory: () => tf.memory(),
        dispose: (tensor: any) => tf.dispose(tensor),
        disposeVariables: () => (tf as any).disposeVariables?.(),
        tidy: <T>(fn: () => T) => (tf as any).tidy(fn) as unknown as T,
        version: (tf as any).version || "unknown",
      },
      faceLandmarksDetection: {
        SupportedModels: {
          MediaPipeFaceMesh:
            faceLandmarksDetection.SupportedModels?.MediaPipeFaceMesh ||
            "MediaPipeFaceMesh",
        },
        createDetector: async (
          _modelName: string,
          config?: Record<string, unknown>,
        ) => {
          const detector = await faceLandmarksDetection.createDetector(
            faceLandmarksDetection.SupportedModels.MediaPipeFaceMesh,
            {
              runtime: "tfjs",
              refineLandmarks: true,
              maxFaces: CONFIG.MAX_FACES,
              ...config,
            },
          );
          return detector as unknown as FaceDetector;
        },
      },
    };
  } catch (error) {
    console.error("Failed to load TensorFlow modules:", error);
    throw error;
  }
}

// Public API
export async function loadTensorflowFaceModules(
  options?: LoadOptions,
): Promise<TensorflowFaceModules> {
  if (options?.signal?.aborted) {
    throw createAbortError();
  }

  // Return cached modules if still valid
  if (moduleCache.modules && isCacheValid()) {
    moduleCache.lastAccess = Date.now();
    return moduleCache.modules;
  }

  // Deduplicate concurrent calls
  if (tensorflowFaceModulesPromise && moduleCache.isLoading) {
    return raceWithAbort(tensorflowFaceModulesPromise, options?.signal);
  }

  if (moduleCache.error && moduleCache.retryCount >= CONFIG.MAX_RETRIES) {
    clearModuleCache();
  }

  moduleCache.isLoading = true;
  moduleCache.error = null;

  tensorflowFaceModulesPromise = (async () => {
    try {
      const modules = await loadRealModules();
      moduleCache.modules = modules;
      moduleCache.lastAccess = Date.now();
      moduleCache.isLoading = false;
      moduleCache.retryCount = 0;
      return modules;
    } catch (error: any) {
      moduleCache.error = error;
      moduleCache.retryCount++;
      moduleCache.isLoading = false;

      if (moduleCache.retryCount < CONFIG.MAX_RETRIES) {
        await sleep(CONFIG.RETRY_DELAY * moduleCache.retryCount);
        tensorflowFaceModulesPromise = null;
        return loadTensorflowFaceModules();
      }

      const offlineModules = createOfflineTensorflowModules();
      moduleCache.modules = offlineModules;
      moduleCache.lastAccess = Date.now();
      return offlineModules;
    }
  })();

  return raceWithAbort(tensorflowFaceModulesPromise, options?.signal);
}

// Create or reuse cached face detector with strict deduplication
export async function createFaceDetector(
  config: FaceDetectionConfig = {},
  options?: LoadOptions,
): Promise<FaceDetector> {
  if (options?.signal?.aborted) {
    throw createAbortError();
  }

  const resolvedConfig = {
    runtime: config.runtime || "tfjs",
    maxFaces: config.maxFaces || CONFIG.MAX_FACES,
    refineLandmarks: config.refineLandmarks !== false,
    modelType: config.modelType || CONFIG.MODEL_TYPE,
  };
  const configKey = JSON.stringify(resolvedConfig);

  // Reuse cached detector if config matches and still valid
  if (
    moduleCache.detector &&
    moduleCache.detectorKey === configKey &&
    isCacheValid()
  ) {
    moduleCache.lastAccess = Date.now();
    return moduleCache.detector;
  }

  // Deduplicate simultaneous detector creation
  if (detectorCreatePromise && moduleCache.detectorKey === configKey) {
    return raceWithAbort(detectorCreatePromise, options?.signal);
  }

  moduleCache.detectorKey = configKey;
  detectorCreatePromise = (async () => {
    try {
      const modules = await loadTensorflowFaceModules();

      // Dispose mismatched detector before replacing
      if (moduleCache.detector) {
        try {
          await moduleCache.detector.dispose();
        } catch {
          // ignore
        }
        moduleCache.detector = null;
      }

      const detector = await modules.faceLandmarksDetection.createDetector(
        modules.faceLandmarksDetection.SupportedModels.MediaPipeFaceMesh,
        resolvedConfig,
      );

      moduleCache.detector = detector;
      moduleCache.lastAccess = Date.now();
      return detector;
    } catch (error) {
      console.error("Failed to create face detector:", error);
      moduleCache.detectorKey = null;
      return createOfflineFaceDetector();
    } finally {
      detectorCreatePromise = null;
    }
  })();

  return raceWithAbort(detectorCreatePromise, options?.signal);
}

// Dispose detector & release WebGL allocations (e.g. on logout or explicit cleanup)
export async function disposeFaceDetector(): Promise<void> {
  if (moduleCache.detector) {
    try {
      await moduleCache.detector.dispose();
    } catch {
      // Ignore already-disposed detector
    }
    moduleCache.detector = null;
    moduleCache.detectorKey = null;
  }
}

export async function cleanupBiometricResources(): Promise<void> {
  await disposeFaceDetector();
  try {
    if (moduleCache.modules?.tf?.disposeVariables) {
      moduleCache.modules.tf.disposeVariables();
    }
  } catch {
    // ignore WebGL cleanup failures
  }
}

registerBiometricCleanup(cleanupBiometricResources);

// Clear all cached modules
export function clearFaceModules(): void {
  void disposeFaceDetector();
  clearModuleCache();
  faceApiLoadedPromise = null;
  faceApiModelsReady = false;
  ssdModelPromise = null;
  faceRecognitionInitPromise = null;
}

// Check if modules are available (zero side-effects)
export function isFaceDetectionAvailable(): boolean {
  return (
    moduleCache.modules !== null &&
    moduleCache.modules.tf.getBackend() !== "offline" &&
    isCacheValid()
  );
}

export function isFaceApiModelsLoaded(): boolean {
  return faceApiModelsReady;
}

// Get module status
export function getFaceModuleStatus(): {
  loaded: boolean;
  faceApiLoaded: boolean;
  backend: string;
  error: string | null;
  retryCount: number;
} {
  return {
    loaded: isFaceDetectionAvailable(),
    faceApiLoaded: faceApiModelsReady,
    backend: moduleCache.modules?.tf.getBackend() || "none",
    error: moduleCache.error?.message || null,
    retryCount: moduleCache.retryCount,
  };
}

// Detect face from image/video element
export async function detectFace(
  input: HTMLImageElement | HTMLVideoElement | HTMLCanvasElement,
  config?: FaceDetectionConfig,
): Promise<DetectedFace | null> {
  try {
    const detector = await createFaceDetector(config);
    const faces = await detector.estimateFaces(input, {
      maxFaces: 1,
      minDetectionConfidence:
        config?.minDetectionConfidence || CONFIG.DETECTION_CONFIDENCE,
    });

    return faces.length > 0 ? faces[0] : null;
  } catch (error) {
    console.error("Face detection failed:", error);
    return null;
  }
}

// Extract face landmarks as template
export function extractFaceTemplate(face: DetectedFace): number[] {
  if (!face?.keypoints) return [];
  return face.keypoints.flatMap((kp) => [kp.x, kp.y, kp.z || 0]);
}

// Check if face is properly positioned (supports both normalized 0..1 and pixel coordinates)
export function isFaceWellPositioned(
  face: DetectedFace,
  frameWidth?: number,
  frameHeight?: number,
): {
  isCentered: boolean;
  isCloseEnough: boolean;
  isLookingStraight: boolean;
  score: number;
} {
  if (!face?.box || !face?.keypoints) {
    return {
      isCentered: false,
      isCloseEnough: false,
      isLookingStraight: false,
      score: 0,
    };
  }

  const { box } = face;
  const isPixelSpace = box.xMax > 1.5 || box.yMax > 1.5;
  const w = isPixelSpace ? frameWidth || Math.max(box.xMax, 640) : 1;
  const h = isPixelSpace ? frameHeight || Math.max(box.yMax, 480) : 1;

  const xMin = box.xMin / w;
  const xMax = box.xMax / w;
  const yMin = box.yMin / h;
  const yMax = box.yMax / h;

  const faceCenterX = (xMin + xMax) / 2;
  const faceCenterY = (yMin + yMax) / 2;
  const isCentered =
    Math.abs(faceCenterX - 0.5) < 0.2 && Math.abs(faceCenterY - 0.5) < 0.2;

  const faceArea = Math.max(0, xMax - xMin) * Math.max(0, yMax - yMin);
  const isCloseEnough = faceArea > 0.08 && faceArea < 0.6;

  const noseKeypoint = face.keypoints.find((kp) => kp.name === "noseTip");
  const leftEyeKeypoint = face.keypoints.find((kp) => kp.name === "leftEye");
  const rightEyeKeypoint = face.keypoints.find((kp) => kp.name === "rightEye");

  let isLookingStraight = false;
  if (noseKeypoint && leftEyeKeypoint && rightEyeKeypoint) {
    const eyeCenterX = (leftEyeKeypoint.x + rightEyeKeypoint.x) / 2 / w;
    const eyeCenterY = (leftEyeKeypoint.y + rightEyeKeypoint.y) / 2 / h;
    const noseToEyeCenterX = Math.abs(noseKeypoint.x / w - eyeCenterX);
    const noseToEyeCenterY = Math.abs(noseKeypoint.y / h - eyeCenterY);
    isLookingStraight =
      noseToEyeCenterX < 0.06 &&
      noseToEyeCenterY > 0.04 &&
      noseToEyeCenterY < 0.3;
  }

  const score =
    [
      isCentered ? 1 : 0,
      isCloseEnough ? 1 : 0,
      isLookingStraight ? 1 : 0,
    ].reduce((sum, val) => sum + val, 0) / 3;

  return { isCentered, isCloseEnough, isLookingStraight, score };
}

// ============================================
// Face-API Lazy Module & Model Loader
// ============================================

async function getFaceApiModule(
  options?: LoadOptions,
): Promise<typeof import("@vladmandic/face-api")> {
  if (options?.signal?.aborted) {
    throw createAbortError();
  }
  if (cachedFaceApiModule) {
    return cachedFaceApiModule;
  }
  if (!faceApiModulePromise) {
    faceApiModulePromise = import("@vladmandic/face-api")
      .then((mod) => {
        cachedFaceApiModule = mod;
        return mod;
      })
      .catch((err) => {
        faceApiModulePromise = null;
        throw err;
      });
  }
  return raceWithAbort(faceApiModulePromise, options?.signal);
}

export async function initializeFaceRecognition(
  options?: LoadOptions,
): Promise<void> {
  if (options?.signal?.aborted) {
    throw createAbortError();
  }
  if (!faceRecognitionInitPromise) {
    faceRecognitionInitPromise = (async () => {
      try {
        await Promise.all([loadTensorflowFaceModules(), loadFaceApiModels()]);
      } catch (err) {
        faceRecognitionInitPromise = null;
        throw err;
      }
    })();
  }
  return raceWithAbort(faceRecognitionInitPromise, options?.signal);
}

export async function loadFaceApiModels(options?: LoadOptions): Promise<void> {
  if (options?.signal?.aborted) {
    throw createAbortError();
  }
  if (faceApiModelsReady) {
    return;
  }

  if (!faceApiLoadedPromise) {
    faceApiLoadedPromise = (async () => {
      try {
        const faceapi = await getFaceApiModule();

        // Load ONLY local SHA-256-pinned models from /models subdirectories in parallel
        const loads: Promise<void>[] = [];
        if (!faceapi.nets.tinyFaceDetector.isLoaded) {
          loads.push(
            faceapi.nets.tinyFaceDetector
              .loadFromUri("/models/tiny_face_detector")
              .catch(() => faceapi.nets.tinyFaceDetector.loadFromUri("/models")),
          );
        }
        if (!faceapi.nets.faceLandmark68Net.isLoaded) {
          loads.push(
            faceapi.nets.faceLandmark68Net
              .loadFromUri("/models/face_landmark_68")
              .catch(() => faceapi.nets.faceLandmark68Net.loadFromUri("/models")),
          );
        }
        if (!faceapi.nets.faceRecognitionNet.isLoaded) {
          loads.push(
            faceapi.nets.faceRecognitionNet
              .loadFromUri("/models/face_recognition")
              .catch(() => faceapi.nets.faceRecognitionNet.loadFromUri("/models")),
          );
        }

        await Promise.all(loads);
        faceApiModelsReady = true;
      } catch {
        try {
          const faceapi = await getFaceApiModule();
          await Promise.all([
            faceapi.nets.tinyFaceDetector.loadFromUri("/models"),
            faceapi.nets.faceLandmark68Net.loadFromUri("/models"),
            faceapi.nets.faceRecognitionNet.loadFromUri("/models"),
          ]);
          faceApiModelsReady = true;
        } catch (fallbackErr) {
          console.error("Face-API model load failed:", fallbackErr);
          faceApiLoadedPromise = null;
          throw fallbackErr;
        }
      }
    })();
  }

  return raceWithAbort(faceApiLoadedPromise, options?.signal);
}

export async function generateFaceEmbedding(
  input: HTMLImageElement | HTMLVideoElement | HTMLCanvasElement,
): Promise<number[] | null> {
  try {
    const faceapi = await getFaceApiModule();
    await loadFaceApiModels();

    // Always detect ALL faces first — fail closed immediately when 0 or >1 faces are present
    const allDetections = await faceapi
      .detectAllFaces(
        input as any,
        new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.4 }),
      )
      .withFaceLandmarks()
      .withFaceDescriptors();

    if (allDetections.length > 1) {
      return null;
    }

    if (allDetections.length === 1 && allDetections[0]?.descriptor) {
      return Array.from(allDetections[0].descriptor);
    }

    try {
      if (!faceapi.nets.ssdMobilenetv1.isLoaded) {
        if (!ssdModelPromise) {
          ssdModelPromise = faceapi.nets.ssdMobilenetv1
            .loadFromUri("/models/ssd_mobilenetv1")
            .catch(() => faceapi.nets.ssdMobilenetv1.loadFromUri("/models"))
            .catch((e) => {
              ssdModelPromise = null;
              throw e;
            });
        }
        await ssdModelPromise;
      }
      const ssdAll = await faceapi
        .detectAllFaces(
          input as any,
          new faceapi.SsdMobilenetv1Options({ minConfidence: 0.4 }),
        )
        .withFaceLandmarks()
        .withFaceDescriptors();

      if (ssdAll.length === 1 && ssdAll[0]?.descriptor) {
        return Array.from(ssdAll[0].descriptor);
      }
    } catch {
      // Ignore fallback SSD error
    }

    return null;
  } catch (error) {
    console.error("Failed to generate face embedding:", error);
    return null;
  }
}

export async function detectAllFacesApi(
  input: HTMLImageElement | HTMLVideoElement | HTMLCanvasElement,
) {
  try {
    const faceapi = await getFaceApiModule();
    await loadFaceApiModels();

    const options = new faceapi.TinyFaceDetectorOptions({
      inputSize: 320,
      scoreThreshold: 0.35,
    });
    const detections = await faceapi
      .detectAllFaces(input as any, options)
      .withFaceLandmarks();

    return (detections || []).map((detection) => {
      const box = detection.detection.box;
      const positions = detection.landmarks.positions;
      return {
        box: {
          xMin: box.x,
          yMin: box.y,
          xMax: box.x + box.width,
          yMax: box.y + box.height,
          width: box.width,
          height: box.height,
        },
        keypoints: positions.map((p) => ({ x: p.x, y: p.y })),
        score: detection.detection.score,
      };
    });
  } catch (err) {
    console.warn("Face-API multi-face detection error:", err);
    return [];
  }
}

export async function detectSingleFaceApi(
  input: HTMLImageElement | HTMLVideoElement | HTMLCanvasElement,
) {
  const faces = await detectAllFacesApi(input);
  return faces.length === 1 ? faces[0] : null;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a || !b || a.length === 0 || b.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export default {
  loadTensorflowFaceModules,
  createFaceDetector,
  disposeFaceDetector,
  cleanupBiometricResources,
  clearFaceModules,
  isFaceDetectionAvailable,
  isFaceApiModelsLoaded,
  getFaceModuleStatus,
  detectFace,
  extractFaceTemplate,
  isFaceWellPositioned,
  initializeFaceRecognition,
  loadFaceApiModels,
  generateFaceEmbedding,
  detectAllFacesApi,
  detectSingleFaceApi,
  cosineSimilarity,
};
