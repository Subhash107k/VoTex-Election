import React, { useState, useEffect, useCallback, useRef } from "react";
import {
  Terminal,
  Copy,
  Trash2,
  Mail,
  RefreshCw,
  Check,
  Bell,
  AlertTriangle,
} from "lucide-react";
import type { DispatchLog } from "../../types.js";
import { ApiError } from "../../services/apiClient";
import {
  computeBackoffDelayMs,
  fetchWithCache,
  getEndpointCooldownMs,
  invalidateCache,
} from "../../utils/apiCache";

interface NotificationConsoleProps {
  userRole?: string;
}

const DISPATCH_ADMIN_ROLES = new Set(["super administrator", "administrator"]);
const DISPATCH_ENDPOINT = "/api/system/dispatches";
const BASE_POLL_INTERVAL_MS = 30_000;
const MAX_CONSECUTIVE_FAILURES = 3;

export function canAccessDispatchConsole(userRole?: string): boolean {
  return DISPATCH_ADMIN_ROLES.has(String(userRole || "").trim().toLowerCase());
}

export default function NotificationConsole({
  userRole,
}: NotificationConsoleProps) {
  const [logs, setLogs] = useState<DispatchLog[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [unavailableReason, setUnavailableReason] = useState<string | null>(null);
  const [retryCountdownSec, setRetryCountdownSec] = useState(0);

  const isAuthorizedAdmin = canAccessDispatchConsole(userRole);
  const abortControllerRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const consecutiveFailuresRef = useRef(0);
  const stoppedForErrorRef = useRef(false);

  const getAuthHeaders = useCallback((): Record<string, string> | null => {
    const token = localStorage.getItem("votex_token");
    return token ? { Authorization: `Bearer ${token}` } : null;
  }, []);

  const clearScheduledPoll = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const fetchLogs = useCallback(
    async (options: { forceRefresh?: boolean; manual?: boolean } = {}) => {
      if (!isAuthorizedAdmin) return;
      const headers = getAuthHeaders();
      if (!headers) {
        setUnavailableReason("Sign in as an Administrator to view dispatch logs.");
        return;
      }

      if (options.manual) {
        consecutiveFailuresRef.current = 0;
        stoppedForErrorRef.current = false;
      }

      const cooldownMs = getEndpointCooldownMs(DISPATCH_ENDPOINT);
      if (cooldownMs > 0) {
        const sec = Math.ceil(cooldownMs / 1000);
        setRetryCountdownSec(sec);
        setUnavailableReason(
          `Rate limited by server. Next refresh allowed in ${sec}s.`,
        );
        return;
      }

      // Cancel any superseded request
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      try {
        setLoading(true);
        const data = await fetchWithCache<{ logs?: DispatchLog[] }>(
          DISPATCH_ENDPOINT,
          { headers, signal: controller.signal },
          {
            ttlMs: 10_000,
            forceRefresh: options.forceRefresh ?? false,
            maxRetries: 0,
          },
        );
        if (controller.signal.aborted) return;

        consecutiveFailuresRef.current = 0;
        stoppedForErrorRef.current = false;
        setUnavailableReason(null);
        setRetryCountdownSec(0);
        setLogs(Array.isArray(data?.logs) ? data.logs : []);
      } catch (error: unknown) {
        if ((error as any)?.name === "AbortError" || controller.signal.aborted) {
          return;
        }

        if (error instanceof ApiError) {
          if (error.status === 401 || error.status === 403 || error.status === 404) {
            stoppedForErrorRef.current = true;
            setUnavailableReason(
              error.status === 404
                ? "Dispatch log endpoint is unavailable in this environment."
                : "Administrator authorization is required to inspect dispatch logs.",
            );
            return;
          }

          if (error.status === 429) {
            consecutiveFailuresRef.current += 1;
            const waitMs =
              error.retryAfterMs ??
              computeBackoffDelayMs(consecutiveFailuresRef.current - 1, {
                baseMs: 15_000,
                maxMs: 120_000,
              });
            const waitSec = Math.max(1, Math.ceil(waitMs / 1000));
            setRetryCountdownSec(waitSec);
            setUnavailableReason(
              `Temporarily rate limited (HTTP 429). Backing off for ${waitSec}s.`,
            );
            if (consecutiveFailuresRef.current >= MAX_CONSECUTIVE_FAILURES) {
              stoppedForErrorRef.current = true;
            }
            return;
          }
        }

        consecutiveFailuresRef.current += 1;
        if (consecutiveFailuresRef.current >= MAX_CONSECUTIVE_FAILURES) {
          stoppedForErrorRef.current = true;
          setUnavailableReason(
            "Dispatch console temporarily unavailable. Click Refresh to try again.",
          );
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    },
    [getAuthHeaders, isAuthorizedAdmin],
  );

  const clearLogs = async () => {
    const headers = getAuthHeaders();
    if (!headers || !isAuthorizedAdmin) return;

    try {
      const res = await fetch("/api/system/dispatches/clear", {
        method: "POST",
        headers,
      });
      if (res.ok) {
        invalidateCache("/api/system/dispatches");
        setLogs([]);
      }
    } catch {
      setUnavailableReason("Unable to clear dispatch logs right now.");
    }
  };

  // Countdown tick for rate-limit feedback banner
  useEffect(() => {
    if (retryCountdownSec <= 0) return;
    const timer = setInterval(() => {
      setRetryCountdownSec((prev) => {
        if (prev <= 1) {
          setUnavailableReason(null);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [retryCountdownSec]);

  // Fetch & poll ONLY while the drawer is open, visible, and authorized (never on closed page loads!)
  useEffect(() => {
    if (!isOpen || !isAuthorizedAdmin) {
      clearScheduledPoll();
      abortControllerRef.current?.abort();
      return;
    }

    let active = true;

    const scheduleNext = () => {
      clearScheduledPoll();
      if (!active || stoppedForErrorRef.current) return;

      const cooldownMs = getEndpointCooldownMs(DISPATCH_ENDPOINT);
      const delayMs =
        cooldownMs > 0
          ? cooldownMs
          : consecutiveFailuresRef.current > 0
            ? computeBackoffDelayMs(consecutiveFailuresRef.current - 1, {
                baseMs: BASE_POLL_INTERVAL_MS,
                maxMs: 120_000,
              })
            : BASE_POLL_INTERVAL_MS;

      pollTimerRef.current = setTimeout(async () => {
        if (!active) return;
        if (!document.hidden && !stoppedForErrorRef.current) {
          await fetchLogs({ forceRefresh: true });
        }
        scheduleNext();
      }, delayMs);
    };

    const handleVisibility = () => {
      if (!active) return;
      if (document.hidden) {
        clearScheduledPoll();
      } else if (!stoppedForErrorRef.current) {
        void fetchLogs().finally(scheduleNext);
      }
    };

    void fetchLogs().finally(scheduleNext);
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      active = false;
      clearScheduledPoll();
      abortControllerRef.current?.abort();
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [isOpen, isAuthorizedAdmin, fetchLogs, clearScheduledPoll]);

  if (!isAuthorizedAdmin) {
    return null;
  }

  const handleCopy = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const extractOTP = (body: string): string => {
    const match = body.match(/\b\d{6}\b/);
    return match ? match[0] : "";
  };

  return (
    <div className="fixed bottom-4 right-4 z-50">
      {/* Floating Toggle Button */}
      <button
        type="button"
        id="btn-toggle-notification-console"
        onClick={() => setIsOpen((prev) => !prev)}
        className="flex items-center gap-2 bg-slate-900 hover:bg-slate-800 text-amber-400 font-mono text-xs px-4 py-3 rounded-xl shadow-lg border border-slate-700 font-semibold cursor-pointer transition-transform duration-300 active:scale-95"
      >
        <div className="relative">
          <Terminal className="w-4 h-4" />
          {logs.length > 0 && (
            <span className="absolute -top-1.5 -right-1.5 w-2 h-2 rounded-full bg-red-500 ring-2 ring-slate-900" />
          )}
        </div>
        <span>SMTP & SMS Console ({logs.length})</span>
      </button>

      {/* Drawer Container */}
      {isOpen && (
        <div className="absolute bottom-16 right-0 w-[360px] md:w-[420px] bg-slate-950 border border-slate-800 rounded-2xl shadow-2xl flex flex-col overflow-hidden max-h-[500px]">
          {/* Header */}
          <div className="bg-slate-900 px-4 py-3 border-b border-slate-800 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Terminal className="w-4 h-4 text-emerald-400" />
              <span className="text-white font-mono text-xs font-bold uppercase tracking-wider">
                VoTex Communication Logger
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void fetchLogs({ forceRefresh: true, manual: true })}
                disabled={loading || retryCountdownSec > 0}
                className="p-1 text-slate-400 hover:text-white rounded transition-colors disabled:opacity-50 cursor-pointer"
                title={
                  retryCountdownSec > 0
                    ? `Retry available in ${retryCountdownSec}s`
                    : "Refresh logs"
                }
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`}
                />
              </button>
              <button
                type="button"
                onClick={() => void clearLogs()}
                className="p-1 text-slate-400 hover:text-red-400 rounded transition-colors cursor-pointer"
                title="Clear buffer"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                className="text-slate-400 hover:text-white font-semibold text-xs ml-2 cursor-pointer font-sans"
              >
                ✕
              </button>
            </div>
          </div>

          {/* Temporarily unavailable / rate-limited state */}
          {unavailableReason && (
            <div className="px-4 py-2.5 bg-amber-500/10 border-b border-amber-500/20 flex items-center gap-2 text-[11px] text-amber-300 font-mono">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-400" />
              <span className="flex-1">{unavailableReason}</span>
            </div>
          )}

          {/* Body List */}
          <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-3 min-h-[220px]">
            {loading && logs.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <RefreshCw className="w-6 h-6 text-emerald-400 animate-spin mb-2" />
                <p className="text-[11px] text-slate-400 font-mono">
                  Loading dispatch records...
                </p>
              </div>
            ) : logs.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <Terminal className="w-8 h-8 text-slate-800 mb-2" />
                <p className="text-[11px] text-slate-500 font-mono">
                  No communication packets captured.
                </p>
                <p className="text-[10px] text-slate-600 max-w-[240px] mt-1">
                  Triggers send operations upon voter registration, login
                  authentication requests, or voting ballot casting.
                </p>
              </div>
            ) : (
              logs.map((log) => {
                const otp = extractOTP(log.body);
                const showOtp = log.type === "SMS" && Boolean(otp);
                return (
                  <div
                    key={log.id}
                    className="bg-slate-900/60 rounded-xl p-3 border border-slate-800 hover:border-slate-700 transition-all flex flex-col gap-2"
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        {log.type === "Email" ? (
                          <span className="text-blue-400 bg-blue-500/10 px-1.5 py-0.5 rounded text-[9px] font-mono font-bold flex items-center gap-1">
                            <Mail className="w-2.5 h-2.5" />{" "}
                            {showOtp ? "EMAIL OTP" : "EMAIL"}
                          </span>
                        ) : (
                          <span className="text-emerald-400 bg-emerald-500/10 px-1.5 py-0.5 rounded text-[9px] font-mono font-bold flex items-center gap-1">
                            <Bell className="w-2.5 h-2.5" /> SMS OTP
                          </span>
                        )}
                        <span className="text-slate-500 text-[10px] font-mono">
                          {new Date(log.timestamp).toLocaleTimeString()}
                        </span>
                      </div>

                      {showOtp && (
                        <button
                          type="button"
                          onClick={() => handleCopy(otp, log.id)}
                          className="flex items-center gap-1 text-[10px] font-mono font-bold bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 px-2 py-0.5 rounded transition-all cursor-pointer border border-amber-500/20"
                        >
                          {copiedId === log.id ? (
                            <>
                              <Check className="w-3 h-3 text-emerald-400" />
                              <span>Copied OTP!</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-3 h-3" />
                              <span>OTP: {otp}</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>

                    <div className="font-sans text-[11px]">
                      <div className="text-slate-400 font-semibold truncate">
                        Target: {log.to}
                      </div>
                      <div className="text-white font-medium mt-0.5 border-b border-slate-800 pb-1 mb-1 font-mono text-[10px]">
                        Subject: {log.title}
                      </div>
                      <p className="text-slate-300 whitespace-pre-wrap font-mono leading-relaxed text-[10px] bg-slate-950 p-2 rounded border border-slate-800">
                        {log.body}
                      </p>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Footer informational */}
          <div className="bg-slate-900 text-slate-500 text-[9px] font-mono px-4 py-2 text-center border-t border-slate-800 select-none">
            Admin dispatch telemetry • Auto-refreshes every 30s while open
          </div>
        </div>
      )}
    </div>
  );
}
