import type { ChangeEvent, RefObject } from "react";
import { Fingerprint, ShieldAlert } from "lucide-react";

export interface FingerprintCaptureCardProps {
  leftPreview: string;
  rightPreview: string;
  fingerprintImage: string;
  fingerprintCameraActive: boolean;
  fingerprintVideoRef: RefObject<HTMLVideoElement | null>;
  selectedSide: "left" | "right";
  biometricStatus: "idle" | "checking" | "clear" | "duplicate";
  fingerprintMatchUser: string;
  onSelectSide: (side: "left" | "right") => void;
  onCapture: (side: "left" | "right") => void;
  onCaptureFrame: () => void;
  onUpload: (side: "left" | "right", e: ChangeEvent<HTMLInputElement>) => void;
  onReset: () => void;
}

/**
 * Stage E Security Fix (FING-01 / FING-02):
 * Removes deceptive webcam scanlines and ordinary-camera fingerprint claims.
 * Explicitly informs users that standard webcams/phone cameras cannot capture
 * forensic fingerprint ridge detail (`CAMERA_CAPTURE_UNSUPPORTED`) and directs
 * them to Platform Biometric Authentication (WebAuthn) or certified scanners.
 */
export default function FingerprintCaptureCard(_props: FingerprintCaptureCardProps) {
  return (
    <section
      aria-label="Fingerprint Hardware Notice"
      className="rounded-2xl border border-amber-500/40 bg-slate-950/80 p-5 text-slate-200"
    >
      <div className="flex items-center gap-2 border-b border-slate-800 pb-2.5">
        <Fingerprint className="h-4 w-4 text-amber-400" aria-hidden="true" />
        <h3 className="text-xs font-bold uppercase tracking-wider text-white">
          Fingerprint Verification Policy
        </h3>
      </div>

      <div role="status" className="mt-3 flex items-start gap-2.5 text-xs leading-relaxed">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
        <div className="space-y-1.5">
          <p className="font-semibold text-amber-200">
            Ordinary webcams and file uploads cannot be used for biometric fingerprint verification
            (<code className="font-mono">CAMERA_CAPTURE_UNSUPPORTED</code>).
          </p>
          <p className="text-slate-400">
            To verify using your device&apos;s built-in biometric hardware (Android BiometricPrompt,
            Windows Hello, or Touch ID), use <strong>Platform Biometric Authentication (WebAuthn)</strong>.
            Dedicated external USB fingerprint readers require a certified, allowlisted scanner SDK
            (<code className="font-mono">EXTERNAL_READER_REQUIRED</code>).
          </p>
        </div>
      </div>
    </section>
  );
}
