/**
 * VoTex Fingerprint & Platform Biometric Capability Detection Service (Stage E)
 *
 * Strictly distinguishes four separate capabilities:
 *  1. Dedicated fingerprint sensor hardware (native/external reader SDK)
 *  2. Platform biometric authentication (W3C WebAuthn / Android BiometricPrompt / Windows Hello / Touch ID)
 *  3. Ordinary camera availability (NEVER inferred as fingerprint hardware!)
 *  4. Camera-based fingerprint ridge capture (CAMERA_CAPTURE_UNSUPPORTED on ordinary cameras)
 *
 * Never fabricates hardware availability and never labels generic platform
 * authenticators (Windows Hello / WebAuthn) as FINGERPRINT_ONLY unless
 * modality-specific hardware evidence is verified.
 */

export type DetectedPlatform =
  | "android_web"
  | "android_native"
  | "windows_web"
  | "windows_native"
  | "macos_web"
  | "ios_web"
  | "linux_web"
  | "unknown";

export type FingerprintCapabilityStatus =
  | "AVAILABLE"
  | "AVAILABLE_BUT_NOT_ENROLLED"
  | "UNAVAILABLE"
  | "PERMISSION_REQUIRED"
  | "UNSUPPORTED_PLATFORM"
  | "EXTERNAL_READER_REQUIRED"
  | "ERROR";

export type BiometricAuthMethod =
  | "PLATFORM_BIOMETRIC_AUTHENTICATION"
  | "DEDICATED_FINGERPRINT_SCANNER"
  | "FACE_VERIFICATION"
  | "SUPERVISED_FALLBACK"
  | "NONE";

export type ModalitySpecificityClaim =
  | "PLATFORM_BIOMETRIC_AUTHENTICATION"
  | "DEDICATED_FINGERPRINT_CONFIRMED"
  | "UNAVAILABLE";

export interface ExternalReaderProbeResult {
  connected: boolean;
  vendor?: string;
  model?: string;
  supported?: boolean;
  permissionDenied?: boolean;
  sdkError?: string;
}

export interface NativeAndroidBiometricProbe {
  hasFeatureFingerprint: boolean;
  /** Mirrors Android BiometricManager.canAuthenticate(BIOMETRIC_STRONG) */
  biometricStatus:
    | "BIOMETRIC_SUCCESS"
    | "BIOMETRIC_ERROR_NO_HARDWARE"
    | "BIOMETRIC_ERROR_HW_UNAVAILABLE"
    | "BIOMETRIC_ERROR_NONE_ENROLLED"
    | "BIOMETRIC_ERROR_SECURITY_UPDATE_REQUIRED"
    | "BIOMETRIC_ERROR_UNSUPPORTED";
  deviceCredentialFallbackAvailable: boolean;
  modalityConfirmedFingerprintOnly?: boolean;
}

export interface PlatformCapabilityEnvironment {
  userAgent?: string;
  isSecureContext?: boolean;
  hasPublicKeyCredential?: boolean;
  isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean>;
  enumerateMediaDevices?: () => Promise<Array<{ kind: string; label?: string }>>;
  cameraPermissionDenied?: boolean;
  nativeAndroidProbe?: NativeAndroidBiometricProbe;
  externalReaderProbe?: () => Promise<ExternalReaderProbeResult>;
  purposeBuiltMacroScannerAvailable?: boolean;
}

export interface FingerprintCapabilityResult {
  platform: DetectedPlatform;
  fingerprintHardwareAvailable: boolean;
  fingerprintEnrollmentAvailable: boolean;
  platformBiometricAvailable: boolean;
  dedicatedScannerAvailable: boolean;
  externalReaderAvailable: boolean;
  cameraAvailable: boolean;
  cameraFingerprintCaptureSupported: boolean;
  deviceCredentialFallbackAvailable: boolean;
  authenticationMethod: BiometricAuthMethod;
  modalityClaim: ModalitySpecificityClaim;
  capabilityStatus: FingerprintCapabilityStatus;
  unavailableReason: string | null;
  externalReaderInfo?: {
    vendor?: string;
    model?: string;
    supported: boolean;
  };
  notes: string[];
}

export function detectPlatform(
  userAgent?: string,
  hasNativeAndroid = false,
): DetectedPlatform {
  if (hasNativeAndroid) return "android_native";
  const ua = (
    userAgent ??
    (typeof navigator !== "undefined" ? navigator.userAgent : "")
  ).toLowerCase();
  if (!ua) return "unknown";
  if (ua.includes("android")) return "android_web";
  if (ua.includes("iphone") || ua.includes("ipad") || ua.includes("ipod")) {
    return "ios_web";
  }
  if (ua.includes("windows")) return "windows_web";
  if (ua.includes("mac os x") || ua.includes("macintosh")) return "macos_web";
  if (ua.includes("linux")) return "linux_web";
  return "unknown";
}

function getDefaultBrowserEnvironment(): PlatformCapabilityEnvironment {
  const hasWindow = typeof window !== "undefined";
  const hasNav = typeof navigator !== "undefined";
  const pkc =
    hasWindow && typeof (window as any).PublicKeyCredential === "function"
      ? (window as any).PublicKeyCredential
      : null;

  return {
    userAgent: hasNav ? navigator.userAgent : "",
    isSecureContext: hasWindow ? Boolean(window.isSecureContext) : false,
    hasPublicKeyCredential: Boolean(pkc),
    isUserVerifyingPlatformAuthenticatorAvailable:
      pkc && typeof pkc.isUserVerifyingPlatformAuthenticatorAvailable === "function"
        ? () => pkc.isUserVerifyingPlatformAuthenticatorAvailable()
        : undefined,
    enumerateMediaDevices:
      hasNav &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.enumerateDevices === "function"
        ? () => navigator.mediaDevices.enumerateDevices()
        : undefined,
  };
}

export class FingerprintCapabilityService {
  /**
   * Probes actual device, browser, camera, and external scanner capabilities.
   * Strictly refuses to infer fingerprint capability from generic camera availability
   * and refuses to mislabel WebAuthn/Windows Hello as fingerprint-only.
   */
  static async detectCapabilities(
    envOverride?: PlatformCapabilityEnvironment,
  ): Promise<FingerprintCapabilityResult> {
    const env = envOverride ?? getDefaultBrowserEnvironment();
    const platform = detectPlatform(env.userAgent, Boolean(env.nativeAndroidProbe));
    const notes: string[] = [];

    // 1. Probe camera presence independently — NEVER implies fingerprint capability!
    let cameraAvailable = false;
    if (env.cameraPermissionDenied) {
      notes.push("Camera permission is denied; camera-based face verification requires permission.");
    } else if (env.enumerateMediaDevices) {
      try {
        const devices = await env.enumerateMediaDevices();
        cameraAvailable = devices.some((d) => d.kind === "videoinput");
      } catch {
        cameraAvailable = false;
      }
    }

    // Ordinary phone/laptop webcams CANNOT capture forensic 500 PPI fingerprint ridges.
    const cameraFingerprintCaptureSupported = Boolean(
      env.purposeBuiltMacroScannerAvailable,
    );
    if (cameraAvailable && !cameraFingerprintCaptureSupported) {
      notes.push(
        "Standard webcam/phone camera detected, but ordinary cameras cannot reliably capture fingerprint ridge detail (CAMERA_CAPTURE_UNSUPPORTED).",
      );
    }

    // 2. Probe external dedicated USB/Bluetooth fingerprint scanner if adapter provided
    let dedicatedScannerAvailable = false;
    let externalReaderAvailable = false;
    let externalReaderInfo: FingerprintCapabilityResult["externalReaderInfo"];
    let externalErrorReason: string | null = null;
    let externalPermissionRequired = false;

    if (env.externalReaderProbe) {
      try {
        const reader = await env.externalReaderProbe();
        if (reader.permissionDenied) {
          externalPermissionRequired = true;
          externalErrorReason = "EXTERNAL_READER_PERMISSION_DENIED";
        } else if (reader.sdkError) {
          externalErrorReason = reader.sdkError;
        } else if (reader.connected) {
          externalReaderAvailable = true;
          externalReaderInfo = {
            vendor: reader.vendor,
            model: reader.model,
            supported: Boolean(reader.supported),
          };
          if (reader.supported) {
            dedicatedScannerAvailable = true;
            notes.push(
              `Allowlisted dedicated fingerprint reader connected (${reader.vendor || "Unknown"} ${reader.model || "Reader"}).`,
            );
          } else {
            externalErrorReason = "UNSUPPORTED_SCANNER_MODEL";
            notes.push(
              `Connected USB/Bluetooth reader (${reader.vendor || "Unknown"} ${reader.model || "Unknown"}) is not on the certified allowlist.`,
            );
          }
        }
      } catch (err: any) {
        externalErrorReason = err?.message || "EXTERNAL_READER_PROBE_ERROR";
      }
    }

    // If a certified dedicated external scanner is connected and supported, it provides modality-confirmed fingerprint!
    if (dedicatedScannerAvailable) {
      return {
        platform,
        fingerprintHardwareAvailable: true,
        fingerprintEnrollmentAvailable: true,
        platformBiometricAvailable: false,
        dedicatedScannerAvailable: true,
        externalReaderAvailable: true,
        cameraAvailable,
        cameraFingerprintCaptureSupported,
        deviceCredentialFallbackAvailable: false,
        authenticationMethod: "DEDICATED_FINGERPRINT_SCANNER",
        modalityClaim: "DEDICATED_FINGERPRINT_CONFIRMED",
        capabilityStatus: "AVAILABLE",
        unavailableReason: null,
        externalReaderInfo,
        notes,
      };
    }

    // 3. Handle native Android BiometricManager probe (when running in an Android host/test)
    if (env.nativeAndroidProbe) {
      const a = env.nativeAndroidProbe;
      if (
        a.biometricStatus === "BIOMETRIC_ERROR_NO_HARDWARE" ||
        (!a.hasFeatureFingerprint &&
          a.biometricStatus !== "BIOMETRIC_SUCCESS" &&
          a.biometricStatus !== "BIOMETRIC_ERROR_NONE_ENROLLED")
      ) {
        return {
          platform: "android_native",
          fingerprintHardwareAvailable: false,
          fingerprintEnrollmentAvailable: false,
          platformBiometricAvailable: false,
          dedicatedScannerAvailable: false,
          externalReaderAvailable,
          cameraAvailable,
          cameraFingerprintCaptureSupported,
          deviceCredentialFallbackAvailable: a.deviceCredentialFallbackAvailable,
          authenticationMethod: "NONE",
          modalityClaim: "UNAVAILABLE",
          capabilityStatus: "UNAVAILABLE",
          unavailableReason: "ANDROID_BIOMETRIC_HARDWARE_ABSENT",
          externalReaderInfo,
          notes: [
            ...notes,
            "Android device reports no strong biometric hardware; use Face Verification or Supervised Alternative Verification.",
          ],
        };
      }

      if (a.biometricStatus === "BIOMETRIC_ERROR_NONE_ENROLLED") {
        return {
          platform: "android_native",
          fingerprintHardwareAvailable: a.hasFeatureFingerprint,
          fingerprintEnrollmentAvailable: false,
          platformBiometricAvailable: false,
          dedicatedScannerAvailable: false,
          externalReaderAvailable,
          cameraAvailable,
          cameraFingerprintCaptureSupported,
          deviceCredentialFallbackAvailable: a.deviceCredentialFallbackAvailable,
          authenticationMethod: "NONE",
          modalityClaim: "UNAVAILABLE",
          capabilityStatus: "AVAILABLE_BUT_NOT_ENROLLED",
          unavailableReason: "ANDROID_BIOMETRIC_NOT_ENROLLED",
          externalReaderInfo,
          notes: [
            ...notes,
            "Biometric hardware is present on Android, but no biometric credential is enrolled in OS settings.",
          ],
        };
      }

      if (a.biometricStatus === "BIOMETRIC_SUCCESS") {
        const modalityClaim: ModalitySpecificityClaim =
          a.modalityConfirmedFingerprintOnly
            ? "DEDICATED_FINGERPRINT_CONFIRMED"
            : "PLATFORM_BIOMETRIC_AUTHENTICATION";
        return {
          platform: "android_native",
          fingerprintHardwareAvailable: a.hasFeatureFingerprint,
          fingerprintEnrollmentAvailable: true,
          platformBiometricAvailable: true,
          dedicatedScannerAvailable: false,
          externalReaderAvailable,
          cameraAvailable,
          cameraFingerprintCaptureSupported,
          deviceCredentialFallbackAvailable: a.deviceCredentialFallbackAvailable,
          authenticationMethod: "PLATFORM_BIOMETRIC_AUTHENTICATION",
          modalityClaim,
          capabilityStatus: "AVAILABLE",
          unavailableReason: null,
          externalReaderInfo,
          notes: [
            ...notes,
            "Android BiometricPrompt provides an OS-verified cryptographic assertion without exposing raw fingerprint images or templates.",
          ],
        };
      }

      return {
        platform: "android_native",
        fingerprintHardwareAvailable: a.hasFeatureFingerprint,
        fingerprintEnrollmentAvailable: false,
        platformBiometricAvailable: false,
        dedicatedScannerAvailable: false,
        externalReaderAvailable,
        cameraAvailable,
        cameraFingerprintCaptureSupported,
        deviceCredentialFallbackAvailable: a.deviceCredentialFallbackAvailable,
        authenticationMethod: "NONE",
        modalityClaim: "UNAVAILABLE",
        capabilityStatus: "ERROR",
        unavailableReason: a.biometricStatus,
        externalReaderInfo,
        notes,
      };
    }

    // 4. Web / PWA path: W3C WebAuthn Platform Authenticator detection
    // IMPORTANT: Browsers CANNOT directly inspect a built-in fingerprint sensor or extract templates!
    if (externalPermissionRequired) {
      return {
        platform,
        fingerprintHardwareAvailable: false,
        fingerprintEnrollmentAvailable: false,
        platformBiometricAvailable: false,
        dedicatedScannerAvailable: false,
        externalReaderAvailable,
        cameraAvailable,
        cameraFingerprintCaptureSupported,
        deviceCredentialFallbackAvailable: false,
        authenticationMethod: "NONE",
        modalityClaim: "UNAVAILABLE",
        capabilityStatus: "PERMISSION_REQUIRED",
        unavailableReason: externalErrorReason || "PERMISSION_REQUIRED",
        externalReaderInfo,
        notes,
      };
    }

    if (env.isSecureContext === false) {
      return {
        platform,
        fingerprintHardwareAvailable: false,
        fingerprintEnrollmentAvailable: false,
        platformBiometricAvailable: false,
        dedicatedScannerAvailable: false,
        externalReaderAvailable,
        cameraAvailable,
        cameraFingerprintCaptureSupported,
        deviceCredentialFallbackAvailable: false,
        authenticationMethod: "NONE",
        modalityClaim: "UNAVAILABLE",
        capabilityStatus: "UNSUPPORTED_PLATFORM",
        unavailableReason: "SECURE_CONTEXT_HTTPS_REQUIRED",
        externalReaderInfo,
        notes: [
          ...notes,
          "WebAuthn platform biometric authentication requires HTTPS (or localhost).",
        ],
      };
    }

    if (
      env.hasPublicKeyCredential &&
      env.isUserVerifyingPlatformAuthenticatorAvailable
    ) {
      try {
        const uvpaa = await env.isUserVerifyingPlatformAuthenticatorAvailable();
        if (uvpaa) {
          notes.push(
            platform === "windows_web"
              ? "Windows Hello / WebAuthn platform authenticator detected. OS may authenticate via fingerprint, face, or PIN; reported honestly as PLATFORM_BIOMETRIC_AUTHENTICATION."
              : "Browser WebAuthn user-verifying platform authenticator detected. JavaScript cannot identify a specific fingerprint sensor or access raw templates.",
          );
          return {
            platform,
            // Browser JS CANNOT confirm a physical fingerprint sensor specifically
            fingerprintHardwareAvailable: false,
            fingerprintEnrollmentAvailable: true,
            platformBiometricAvailable: true,
            dedicatedScannerAvailable: false,
            externalReaderAvailable,
            cameraAvailable,
            cameraFingerprintCaptureSupported,
            deviceCredentialFallbackAvailable: true,
            authenticationMethod: "PLATFORM_BIOMETRIC_AUTHENTICATION",
            modalityClaim: "PLATFORM_BIOMETRIC_AUTHENTICATION",
            capabilityStatus: "AVAILABLE",
            unavailableReason: null,
            externalReaderInfo,
            notes,
          };
        }
      } catch (err: any) {
        return {
          platform,
          fingerprintHardwareAvailable: false,
          fingerprintEnrollmentAvailable: false,
          platformBiometricAvailable: false,
          dedicatedScannerAvailable: false,
          externalReaderAvailable,
          cameraAvailable,
          cameraFingerprintCaptureSupported,
          deviceCredentialFallbackAvailable: false,
          authenticationMethod: "NONE",
          modalityClaim: "UNAVAILABLE",
          capabilityStatus: "ERROR",
          unavailableReason: err?.message || "WEBAUTHN_PROBE_FAILED",
          externalReaderInfo,
          notes,
        };
      }
    }

    // Neither WebAuthn UVPAA nor dedicated scanner is available
    const status: FingerprintCapabilityStatus =
      externalErrorReason === "UNSUPPORTED_SCANNER_MODEL"
        ? "UNSUPPORTED_PLATFORM"
        : externalErrorReason
          ? "ERROR"
          : !env.hasPublicKeyCredential
            ? "UNSUPPORTED_PLATFORM"
            : "EXTERNAL_READER_REQUIRED";

    const reason =
      externalErrorReason ||
      (!env.hasPublicKeyCredential
        ? "WEBAUTHN_NOT_SUPPORTED"
        : cameraAvailable && !cameraFingerprintCaptureSupported
          ? "CAMERA_CAPTURE_UNSUPPORTED"
          : "PLATFORM_AUTHENTICATOR_UNAVAILABLE");

    return {
      platform,
      fingerprintHardwareAvailable: false,
      fingerprintEnrollmentAvailable: false,
      platformBiometricAvailable: false,
      dedicatedScannerAvailable: false,
      externalReaderAvailable,
      cameraAvailable,
      cameraFingerprintCaptureSupported,
      deviceCredentialFallbackAvailable: false,
      authenticationMethod: "NONE",
      modalityClaim: "UNAVAILABLE",
      capabilityStatus: status,
      unavailableReason: reason,
      externalReaderInfo,
      notes: [
        ...notes,
        "No user-verifying platform authenticator or allowlisted external fingerprint scanner was detected. Use Face Verification or Supervised Alternative Verification.",
      ],
    };
  }
}
