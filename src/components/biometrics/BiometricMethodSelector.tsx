import React, { useEffect, useState } from "react";
import { Camera, CheckCircle2, Fingerprint, LifeBuoy, Send, ShieldCheck } from "lucide-react";
import { PlatformBiometricVerification } from "./PlatformBiometricVerification";

export type VerificationMethodTab = "face" | "platform_biometric" | "supervised_fallback";

interface BiometricMethodSelectorProps {
  token: string;
  electionId: string;
  activeMethod: VerificationMethodTab;
  onSelectMethod: (method: VerificationMethodTab) => void;
  onWebAuthnVerified: (res: {
    webauthnAssertionId: string;
    modalityClaim: string;
    expiresAt: string;
  }) => void;
  onFallbackTokenReady: (fallbackToken: string) => void;
}

export const BiometricMethodSelector: React.FC<BiometricMethodSelectorProps> = ({
  token,
  electionId,
  activeMethod,
  onSelectMethod,
  onWebAuthnVerified,
  onFallbackTokenReady,
}) => {
  const [fallbackReason, setFallbackReason] = useState<
    "accessibility" | "camera_unavailable" | "inconclusive_biometric" | "device_incompatible"
  >("accessibility");
  const [fallbackNotes, setFallbackNotes] = useState("");
  const [fallbackTokenInput, setFallbackTokenInput] = useState("");
  const [myRequests, setMyRequests] = useState<any[]>([]);
  const [appealNotes, setAppealNotes] = useState("");
  const [statusMsg, setStatusMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const loadMyFallbackRequests = async () => {
    try {
      const res = await fetch("/api/face/fallback/my-requests", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json();
        const all = Array.isArray(data.requests) ? data.requests : [];
        setMyRequests(all.filter((r: any) => r.electionId === electionId));
      }
    } catch {
      // ignore passive refresh error
    }
  };

  useEffect(() => {
    if (activeMethod === "supervised_fallback") {
      void loadMyFallbackRequests();
    }
  }, [activeMethod, electionId]);

  const handleRequestFallback = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrorMsg("");
    setStatusMsg("");
    try {
      const res = await fetch("/api/face/fallback/request", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          electionId,
          reason: fallbackReason,
          notes: fallbackNotes.trim() || "Voter requested accessible alternative verification",
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.message || data.error || "Could not submit fallback request.");
      }
      setStatusMsg(
        `Request ${data.request?.id || ""} submitted. Present your government ID to two election officials for dual-control approval.`,
      );
      setFallbackNotes("");
      await loadMyFallbackRequests();
    } catch (err: any) {
      setErrorMsg(err?.message || "Failed to request alternative verification.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleAppeal = async (requestId: string) => {
    setSubmitting(true);
    setErrorMsg("");
    try {
      const res = await fetch(
        `/api/face/fallback/${encodeURIComponent(requestId)}/appeal`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            appealReason:
              appealNotes.trim() ||
              "Requesting independent oversight review of denied fallback verification.",
          }),
        },
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.message || data.error || "Appeal submission failed.");
      }
      setStatusMsg("Appeal submitted to an independent oversight officer.");
      setAppealNotes("");
      await loadMyFallbackRequests();
    } catch (err: any) {
      setErrorMsg(err?.message || "Appeal submission failed.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleApplyFallbackToken = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    const cleaned = fallbackTokenInput.trim();
    if (!cleaned.startsWith("fbk_") || cleaned.length < 32) {
      setErrorMsg(
        "Enter the complete single-use officer-issued fallback token (starts with fbk_).",
      );
      return;
    }
    onFallbackTokenReady(cleaned);
  };

  return (
    <div className="space-y-4">
      <div
        role="tablist"
        aria-label="Choose Voter Verification Method"
        className="grid grid-cols-1 gap-2 sm:grid-cols-3"
      >
        {(
          [
            { id: "face", label: "Face Verification", icon: Camera },
            {
              id: "platform_biometric",
              label: "Platform Biometric (WebAuthn)",
              icon: Fingerprint,
            },
            {
              id: "supervised_fallback",
              label: "Supervised Fallback",
              icon: LifeBuoy,
            },
          ] as const
        ).map(({ id, label, icon: Icon }) => {
          const selected = activeMethod === id;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => onSelectMethod(id)}
              className={`flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-xs font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 ${
                selected
                  ? "border-emerald-400 bg-emerald-500/20 text-white"
                  : "border-slate-700 bg-slate-900/70 text-slate-300 hover:border-slate-500"
              }`}
            >
              <Icon className="h-4 w-4" aria-hidden="true" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      {activeMethod === "platform_biometric" && (
        <PlatformBiometricVerification
          token={token}
          electionId={electionId}
          mode="verify"
          onVerified={onWebAuthnVerified}
          onFallbackRequested={() => onSelectMethod("supervised_fallback")}
        />
      )}

      {activeMethod === "supervised_fallback" && (
        <div
          role="tabpanel"
          aria-label="Supervised Alternative Verification"
          className="space-y-4 rounded-2xl border border-slate-700/80 bg-slate-900/70 p-4 text-slate-100"
        >
          <div>
            <h4 className="text-sm font-bold text-white">
              Accessible &amp; Supervised Dual-Control Alternative Verification
            </h4>
            <p className="mt-1 text-xs text-slate-300">
              No voter is excluded due to camera issues, worn fingerprints, disabilities, or
              religious/medical head coverings. Two independent election officials verify your
              identity and issue a single-use, election-bound token.
            </p>
          </div>

          {statusMsg && (
            <div
              role="status"
              aria-live="polite"
              className="flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-950/40 p-2.5 text-xs text-emerald-200"
            >
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{statusMsg}</span>
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/40 bg-rose-950/40 p-2.5 text-xs text-rose-200"
            >
              {errorMsg}
            </div>
          )}

          {/* Enter Officer-Issued Token */}
          <form
            onSubmit={handleApplyFallbackToken}
            className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3"
          >
            <label
              htmlFor="votex-fallback-token-input"
              className="block text-xs font-bold text-white"
            >
              Already have an officer-approved single-use token?
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id="votex-fallback-token-input"
                type="password"
                autoComplete="off"
                value={fallbackTokenInput}
                onChange={(e) => setFallbackTokenInput(e.target.value)}
                placeholder="Paste single-use token (fbk_...)"
                className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-xs text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
              />
              <button
                type="submit"
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-emerald-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300"
              >
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                Unlock Ballot with Token
              </button>
            </div>
          </form>

          {/* Submit New Fallback Request */}
          <form
            onSubmit={(e) => void handleRequestFallback(e)}
            className="space-y-2.5 rounded-xl border border-slate-800 bg-slate-950/60 p-3"
          >
            <label
              htmlFor="votex-fallback-reason"
              className="block text-xs font-bold text-white"
            >
              Request Supervised Alternative Verification
            </label>
            <select
              id="votex-fallback-reason"
              value={fallbackReason}
              onChange={(e) => setFallbackReason(e.target.value as any)}
              className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
            >
              <option value="accessibility">
                Accessibility / disability / religious or medical accommodation
              </option>
              <option value="camera_unavailable">Camera unavailable or blocked</option>
              <option value="inconclusive_biometric">
                Repeated biometric verification failure / worn fingerprints
              </option>
              <option value="device_incompatible">Unsupported device or browser</option>
            </select>

            <label htmlFor="votex-fallback-notes" className="sr-only">
              Optional accommodation notes
            </label>
            <textarea
              id="votex-fallback-notes"
              rows={2}
              value={fallbackNotes}
              onChange={(e) => setFallbackNotes(e.target.value)}
              placeholder="Optional notes for the election officer (no sensitive medical details required)"
              className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
            />
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-400/50 bg-sky-500/20 px-4 py-2 text-xs font-bold text-sky-200 hover:bg-sky-500/30 disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              {submitting ? "Submitting..." : "Submit Alternative Verification Request"}
            </button>
          </form>

          {/* Voter Request Status & Appeal */}
          {myRequests.length > 0 && (
            <div className="space-y-2">
              <h5 className="text-xs font-bold text-slate-300">
                Your Requests for This Election
              </h5>
              {myRequests.map((r) => (
                <div
                  key={r.id}
                  className="rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-xs"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-slate-200">{r.id}</span>
                    <span className="rounded-full bg-slate-800 px-2 py-0.5 font-semibold text-amber-300">
                      {r.status}
                    </span>
                  </div>
                  {(r.status === "Denied" || r.status === "Rejected") && (
                    <div className="mt-2 space-y-2 border-t border-slate-800 pt-2">
                      <input
                        type="text"
                        aria-label="Reason for appeal"
                        value={appealNotes}
                        onChange={(e) => setAppealNotes(e.target.value)}
                        placeholder="State reason for independent oversight appeal"
                        className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-white"
                      />
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => void handleAppeal(r.id)}
                        className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-bold text-slate-950 hover:bg-amber-400"
                      >
                        File Independent Oversight Appeal
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default BiometricMethodSelector;
