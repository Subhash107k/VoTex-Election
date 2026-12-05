import React, { useEffect, useState } from "react";
import { CheckCircle2, Fingerprint, KeyRound, ShieldCheck, Trash2 } from "lucide-react";
import {
  FingerprintCapabilityService,
  type FingerprintCapabilityResult,
} from "../../services/fingerprintCapability";
import { FingerprintCapabilityPanel } from "./FingerprintCapabilityPanel";

interface PlatformBiometricVerificationProps {
  token: string;
  electionId?: string;
  mode: "enroll" | "verify";
  onVerified?: (result: {
    webauthnAssertionId: string;
    modalityClaim: string;
    expiresAt: string;
  }) => void;
  onFallbackRequested?: () => void;
}

function base64UrlToUint8Array(b64Url: string): Uint8Array {
  const padded = b64Url.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64Url.length + 3) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function uint8ArrayToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export const PlatformBiometricVerification: React.FC<
  PlatformBiometricVerificationProps
> = ({ token, electionId, mode, onVerified, onFallbackRequested }) => {
  const [capability, setCapability] = useState<FingerprintCapabilityResult | null>(null);
  const [credentials, setCredentials] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [errorMessage, setErrorMessage] = useState<string>("");

  const refreshState = async () => {
    const cap = await FingerprintCapabilityService.detectCapabilities();
    setCapability(cap);
    try {
      const res = await fetch("/api/biometrics/webauthn/credentials", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json();
        setCredentials(Array.isArray(data.credentials) ? data.credentials : []);
      }
    } catch {
      // Ignore network hiccup during passive load
    }
  };

  useEffect(() => {
    void refreshState();
  }, [token]);

  const handleEnrollPlatformCredential = async () => {
    setBusy(true);
    setErrorMessage("");
    setStatusMessage("Requesting server challenge for platform biometric enrollment...");
    try {
      const optRes = await fetch("/api/biometrics/webauthn/register/options", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });
      const optData = await optRes.json();
      if (!optRes.ok || !optData.publicKey) {
        throw new Error(optData.message || optData.error || "Could not start registration.");
      }

      const pk = optData.publicKey;
      const creation = (await navigator.credentials.create({
        publicKey: {
          ...pk,
          challenge: base64UrlToUint8Array(pk.challenge),
          user: {
            ...pk.user,
            id: base64UrlToUint8Array(pk.user.id),
          },
          excludeCredentials: (pk.excludeCredentials || []).map((c: any) => ({
            ...c,
            id: base64UrlToUint8Array(c.id),
          })),
        },
      })) as PublicKeyCredential | null;

      if (!creation) {
        throw new Error("Platform biometric prompt was cancelled.");
      }

      const resp = creation.response as AuthenticatorAttestationResponse;
      const spki =
        typeof (resp as any).getPublicKey === "function"
          ? (resp as any).getPublicKey()
          : null;
      const alg =
        typeof (resp as any).getPublicKeyAlgorithm === "function"
          ? (resp as any).getPublicKeyAlgorithm()
          : -7;
      const authData =
        typeof (resp as any).getAuthenticatorData === "function"
          ? (resp as any).getAuthenticatorData()
          : null;

      if (!spki || !authData) {
        throw new Error(
          "Your browser does not expose WebAuthn SPKI public keys. Please use a modern browser or Face / Supervised Alternative Verification.",
        );
      }

      const verifyRes = await fetch("/api/biometrics/webauthn/register/verify", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          challengeId: optData.challengeId,
          credentialId: uint8ArrayToBase64Url(new Uint8Array(creation.rawId)),
          publicKeySpkiB64: arrayBufferToBase64(spki),
          algorithm: alg,
          clientDataJSONB64Url: uint8ArrayToBase64Url(new Uint8Array(resp.clientDataJSON)),
          authenticatorDataB64Url: uint8ArrayToBase64Url(new Uint8Array(authData)),
          transports:
            typeof (resp as any).getTransports === "function"
              ? (resp as any).getTransports()
              : ["internal"],
          deviceLabel: `${capability?.platform || "browser"} platform authenticator`,
        }),
      });
      const verifyData = await verifyRes.json();
      if (!verifyRes.ok) {
        throw new Error(verifyData.message || verifyData.error || "Enrollment failed.");
      }

      setStatusMessage(
        "Platform biometric credential registered (cryptographic public key only — zero raw fingerprint data stored).",
      );
      await refreshState();
    } catch (err: any) {
      setErrorMessage(err?.message || "Platform biometric registration failed.");
      setStatusMessage("");
    } finally {
      setBusy(false);
    }
  };

  const handleAuthenticateForElection = async () => {
    if (!electionId) return;
    setBusy(true);
    setErrorMessage("");
    setStatusMessage("Prompting device OS authenticator (WebAuthn user verification)...");
    try {
      const optRes = await fetch("/api/biometrics/webauthn/auth/options", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ electionId }),
      });
      const optData = await optRes.json();
      if (!optRes.ok || !optData.publicKey) {
        throw new Error(
          optData.message ||
            optData.error ||
            "No enrolled platform biometric credential found. Register this device first.",
        );
      }

      const pk = optData.publicKey;
      const assertion = (await navigator.credentials.get({
        publicKey: {
          ...pk,
          challenge: base64UrlToUint8Array(pk.challenge),
          allowCredentials: (pk.allowCredentials || []).map((c: any) => ({
            ...c,
            id: base64UrlToUint8Array(c.id),
          })),
        },
      })) as PublicKeyCredential | null;

      if (!assertion) {
        throw new Error("Device biometric prompt was cancelled.");
      }

      const resp = assertion.response as AuthenticatorAssertionResponse;
      const verifyRes = await fetch("/api/biometrics/webauthn/auth/verify", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          electionId,
          challengeId: optData.challengeId,
          credentialId: uint8ArrayToBase64Url(new Uint8Array(assertion.rawId)),
          clientDataJSONB64Url: uint8ArrayToBase64Url(new Uint8Array(resp.clientDataJSON)),
          authenticatorDataB64Url: uint8ArrayToBase64Url(new Uint8Array(resp.authenticatorData)),
          signatureB64Url: uint8ArrayToBase64Url(new Uint8Array(resp.signature)),
        }),
      });
      const verifyData = await verifyRes.json();
      if (!verifyRes.ok || !verifyData.webauthnAssertionId) {
        throw new Error(
          verifyData.message || verifyData.error || "Assertion verification failed.",
        );
      }

      setStatusMessage("Platform biometric assertion cryptographically verified by server.");
      onVerified?.({
        webauthnAssertionId: verifyData.webauthnAssertionId,
        modalityClaim: verifyData.modalityClaim,
        expiresAt: verifyData.expiresAt,
      });
    } catch (err: any) {
      setErrorMessage(err?.message || "Platform biometric verification failed.");
      setStatusMessage("");
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (id: string) => {
    setBusy(true);
    try {
      await fetch(`/api/biometrics/webauthn/credentials/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      await refreshState();
    } finally {
      setBusy(false);
    }
  };

  const activeCredentials = credentials.filter((c) => c.status === "active");

  return (
    <div className="space-y-4">
      <FingerprintCapabilityPanel
        capability={capability}
        loading={busy}
        onRefresh={() => void refreshState()}
      />

      <div className="rounded-2xl border border-slate-700/80 bg-slate-900/70 p-4 text-slate-100">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-sky-400" aria-hidden="true" />
          <h4 className="text-sm font-bold text-white">
            {mode === "enroll"
              ? "Enroll Platform Biometric Authenticator (WebAuthn)"
              : "Verify with Platform Biometric Authenticator"}
          </h4>
        </div>

        <p className="mt-1.5 text-xs text-slate-300">
          Uses your device&apos;s built-in secure authenticator (Android BiometricPrompt, Windows
          Hello, or Touch ID / Face ID) via W3C WebAuthn. VoTex receives only a cryptographic
          assertion and <strong>never accesses or stores raw fingerprint images</strong>.
        </p>

        {statusMessage && (
          <div
            role="status"
            aria-live="polite"
            className="mt-3 flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-950/40 p-2.5 text-xs text-emerald-200"
          >
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{statusMessage}</span>
          </div>
        )}

        {errorMessage && (
          <div
            role="alert"
            className="mt-3 rounded-xl border border-rose-500/40 bg-rose-950/40 p-2.5 text-xs text-rose-200"
          >
            {errorMessage}
          </div>
        )}

        <div className="mt-4 flex flex-wrap gap-2">
          {capability?.platformBiometricAvailable ? (
            <>
              {(mode === "enroll" || activeCredentials.length === 0) && (
                <button
                  type="button"
                  onClick={() => void handleEnrollPlatformCredential()}
                  disabled={busy}
                  className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-emerald-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 disabled:opacity-50"
                >
                  <Fingerprint className="h-4 w-4" aria-hidden="true" />
                  {busy ? "Waiting for device..." : "Register This Device Authenticator"}
                </button>
              )}

              {mode === "verify" && electionId && activeCredentials.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleAuthenticateForElection()}
                  disabled={busy}
                  className="inline-flex items-center gap-2 rounded-xl bg-sky-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-sky-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300 disabled:opacity-50"
                >
                  <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                  {busy ? "Verifying..." : "Verify Identity & Unlock Ballot"}
                </button>
              )}
            </>
          ) : (
            <p className="text-xs text-amber-300">
              Platform biometric authenticator is unavailable on this browser/device. Use Face
              Verification or Supervised Alternative Verification.
            </p>
          )}

          {onFallbackRequested && (
            <button
              type="button"
              onClick={onFallbackRequested}
              className="rounded-xl border border-slate-600 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            >
              Use Supervised Alternative Verification
            </button>
          )}
        </div>

        {activeCredentials.length > 0 && (
          <div className="mt-4 border-t border-slate-800 pt-3">
            <h5 className="text-xs font-semibold text-slate-400">
              Active Platform Credentials ({activeCredentials.length})
            </h5>
            <ul className="mt-2 space-y-1.5">
              {activeCredentials.map((cred) => (
                <li
                  key={cred.id}
                  className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-xs"
                >
                  <div>
                    <span className="font-semibold text-slate-100">{cred.deviceLabel}</span>
                    <span className="ml-2 font-mono text-[11px] text-slate-400">
                      {cred.modalityClaim}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRevoke(cred.id)}
                    aria-label={`Revoke credential ${cred.deviceLabel}`}
                    className="inline-flex items-center gap-1 rounded border border-rose-500/40 px-2 py-1 text-[11px] font-semibold text-rose-300 hover:bg-rose-950/40"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                    Revoke
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
};

export default PlatformBiometricVerification;
