import React from "react";
import {
  Camera,
  CheckCircle2,
  Fingerprint,
  Info,
  ShieldAlert,
  Smartphone,
  Usb,
} from "lucide-react";
import type { FingerprintCapabilityResult } from "../../services/fingerprintCapability";

interface FingerprintCapabilityPanelProps {
  capability: FingerprintCapabilityResult | null;
  loading?: boolean;
  onRefresh?: () => void;
}

export const FingerprintCapabilityPanel: React.FC<FingerprintCapabilityPanelProps> = ({
  capability,
  loading = false,
  onRefresh,
}) => {
  return (
    <section
      aria-label="Device Biometric & Fingerprint Capability Status"
      className="rounded-2xl border border-slate-700/80 bg-slate-900/70 p-4 text-slate-100"
    >
      <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
        <div className="flex items-center gap-2">
          <Fingerprint className="h-4 w-4 text-emerald-400" aria-hidden="true" />
          <h3 className="text-xs font-bold uppercase tracking-wider text-white">
            Device Biometric Capabilities
          </h3>
        </div>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:opacity-50"
          >
            {loading ? "Detecting..." : "Re-check"}
          </button>
        )}
      </div>

      <div aria-live="polite" className="mt-3 space-y-2.5 text-xs">
        {!capability ? (
          <p className="text-slate-400">Checking platform biometric and sensor availability...</p>
        ) : (
          <>
            <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-2.5">
                <dt className="flex items-center gap-1.5 text-slate-400">
                  <Smartphone className="h-3.5 w-3.5" aria-hidden="true" />
                  Detected Platform
                </dt>
                <dd className="mt-1 font-mono font-semibold text-white">
                  {capability.platform}
                </dd>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-2.5">
                <dt className="flex items-center gap-1.5 text-slate-400">
                  <Fingerprint className="h-3.5 w-3.5" aria-hidden="true" />
                  Platform Biometrics (WebAuthn)
                </dt>
                <dd className="mt-1 flex items-center gap-1.5 font-semibold">
                  {capability.platformBiometricAvailable ? (
                    <>
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                      <span className="text-emerald-300">
                        Available ({capability.modalityClaim})
                      </span>
                    </>
                  ) : (
                    <>
                      <ShieldAlert className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
                      <span className="text-amber-300">{capability.capabilityStatus}</span>
                    </>
                  )}
                </dd>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-2.5">
                <dt className="flex items-center gap-1.5 text-slate-400">
                  <Usb className="h-3.5 w-3.5" aria-hidden="true" />
                  Dedicated External Scanner
                </dt>
                <dd className="mt-1 font-semibold text-slate-200">
                  {capability.dedicatedScannerAvailable
                    ? `Connected (${capability.externalReaderInfo?.vendor || "Certified"} ${capability.externalReaderInfo?.model || "Reader"})`
                    : "Not connected (External certified reader required)"}
                </dd>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-2.5">
                <dt className="flex items-center gap-1.5 text-slate-400">
                  <Camera className="h-3.5 w-3.5" aria-hidden="true" />
                  Camera Fingerprint Capture
                </dt>
                <dd className="mt-1 font-semibold text-slate-300">
                  {capability.cameraFingerprintCaptureSupported
                    ? "Certified Macro Optical Module"
                    : `Unsupported (${capability.cameraAvailable ? "Camera for face UX only" : "No camera"})`}
                </dd>
              </div>
            </dl>

            {capability.unavailableReason && (
              <div
                role="status"
                className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-950/30 p-2.5 text-amber-200"
              >
                <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  Reason: <code className="font-mono">{capability.unavailableReason}</code>.
                  Alternative verification methods remain available.
                </span>
              </div>
            )}

            {capability.notes.length > 0 && (
              <ul className="list-disc space-y-1 pl-4 text-slate-400">
                {capability.notes.map((note, idx) => (
                  <li key={idx}>{note}</li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
};

export default FingerprintCapabilityPanel;
