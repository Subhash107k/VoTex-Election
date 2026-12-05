import React, {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import ErrorBoundary from "./components/common/ErrorBoundary";
import Toast from "./components/common/Toast";
import { useBrowserPath } from "./hooks/useBrowserPath";
import { usePersistentTheme } from "./hooks/usePersistentTheme";
import { useToast } from "./hooks/useToast";
import {
  getCurrentUser,
  getUserPreferences,
  loginAccount,
  registerAccount,
  requestPasswordReset,
  resetPassword,
  updateUserPreferences,
} from "./services/authService";
import { ApiError } from "./services/apiClient";
import { clearApiCacheState } from "./utils/apiCache";
import { runBiometricCleanup } from "./utils/biometricCleanup";
import type {
  ForgotPasswordForm,
  ForgotPasswordStep,
  LoginForm,
  RegisterForm,
  ThemeMode,
} from "./types/auth";
import type { User } from "./types";

const SessionManager = lazy(
  () => import("./components/dashboard/SessionManager"),
);
const NotificationConsole = lazy(
  () => import("./components/dashboard/NotificationConsole"),
);
const AdminLoginPage = lazy(
  () => import("./components/Admin/AdminLoginPage"),
);
const AdminPanel = lazy(() => import("./components/Admin/AdminPanel"));
const PublicLanding = lazy(
  () => import("./components/dashboard/PublicLanding"),
);
const LoginPage = lazy(() => import("./components/auth/LoginPage"));
const RegisterPage = lazy(() => import("./components/auth/RegisterPage"));
const ForgotPasswordPage = lazy(
  () => import("./components/auth/ForgotPasswordPage"),
);
const VoterDashboard = lazy(
  () => import("./components/dashboard/VoterDashboard"),
);
const CandidateDashboard = lazy(() =>
  import("./components/dashboard/CandidateDashboard").then((module) => ({
    default: module.CandidateDashboard,
  })),
);
const CompleteProfile = lazy(
  () => import("./components/dashboard/CompleteProfile"),
);
const EditProfile = lazy(
  () => import("./components/dashboard/EditProfile"),
);

const TOKEN_STORAGE_KEY = "votex_token";
const LOGOUT_REASON_KEY = "votex_logout_reason";
const DISPATCH_ADMIN_ROLES = new Set(["Super Administrator", "Administrator"]);

const emptyRegisterForm: RegisterForm = {
  fullName: "",
  username: "",
  email: "",
  mobile: "",
  nationalID: "",
  citizenshipNumber: "",
  dob: "",
  gender: "Male",
  occupation: "",
  password: "",
  confirmPassword: "",
  role: "Voter",
};

const emptyLoginForm: LoginForm = {
  email: "",
  password: "",
};

const emptyForgotPasswordForm: ForgotPasswordForm = {
  email: "",
  code: "",
  newPassword: "",
};

function getErrorMessage(error: unknown) {
  return error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";
}

function isSessionErrorMessage(message: string) {
  const lowerMessage = message.toLowerCase();
  return (
    lowerMessage.includes("expired") ||
    lowerMessage.includes("invalid") ||
    lowerMessage.includes("error")
  );
}

function isInvalidSessionError(error: unknown) {
  return (
    error instanceof ApiError &&
    [401, 403, 404].includes(error.status) &&
    /token|session|identity|auth/i.test(error.message)
  );
}

function calculateAge(dobString: string) {
  const dobDate = new Date(dobString);
  if (Number.isNaN(dobDate.getTime())) return 0;
  const today = new Date();
  let age = today.getFullYear() - dobDate.getFullYear();
  const m = today.getMonth() - dobDate.getMonth();
  if (m < 0 || (m === 0 && today.getDate() < dobDate.getDate())) {
    age -= 1;
  }
  return age;
}

function getHomePath(u: User) {
  if (u.role === "Voter") {
    const isComplete = Boolean(u.isProfileComplete || u.profileCompleted);
    return isComplete ? "/votexDashboard" : "/complete-profile";
  }
  const homeByRole: Record<string, string> = {
    Candidate: "/candidate",
    Administrator: "/admin",
    "Super Administrator": "/admin",
    "Election Officer": "/admin",
    Moderator: "/admin",
    "FAQ Manager": "/admin",
    "Verification Officer": "/admin",
    "Support Staff": "/admin",
  };

  return homeByRole[u.role] ?? "/login";
}

export default function App() {
  const { currentPath, setCurrentPath } = useBrowserPath();
  const { theme, setTheme } = usePersistentTheme();
  const { toast, showToast } = useToast();

  const [token, setToken] = useState<string | null>(() =>
    localStorage.getItem(TOKEN_STORAGE_KEY),
  );
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(() => Boolean(token));
  const [preferencesReady, setPreferencesReady] = useState(false);

  const [regForm, setRegForm] = useState<RegisterForm>(emptyRegisterForm);
  const [regFaceImage, setRegFaceImage] = useState("");
  const [regFaceTemplate, setRegFaceTemplate] = useState<number[] | null>(null);

  const [loginForm, setLoginForm] = useState<LoginForm>(emptyLoginForm);

  const [forgotForm, setForgotForm] = useState<ForgotPasswordForm>(
    emptyForgotPasswordForm,
  );
  const [forgotStep, setForgotStep] = useState<ForgotPasswordStep>("request");

  // Track freshly hydrated token to skip duplicate /api/auth/me immediately after login/register
  const hydratedTokenRef = useRef<string | null>(null);
  // Track last server-synced theme to prevent redundant PUT /api/preferences/me right after GET
  const lastSyncedThemeRef = useRef<ThemeMode | null>(null);

  const clearSession = useCallback(
    (reason?: string, redirectPath: string = "/") => {
      hydratedTokenRef.current = null;
      lastSyncedThemeRef.current = null;
      clearApiCacheState();
      void runBiometricCleanup();
      localStorage.removeItem(TOKEN_STORAGE_KEY);
      localStorage.removeItem("votex_voter_receipts");
      setToken(null);
      setCurrentUser(null);
      setLoading(false);
      setCurrentPath(redirectPath);

      if (reason) {
        localStorage.setItem(LOGOUT_REASON_KEY, reason);
      }
    },
    [setCurrentPath],
  );

  const saveSession = useCallback((newToken: string, user: User) => {
    hydratedTokenRef.current = newToken;
    localStorage.setItem(TOKEN_STORAGE_KEY, newToken);
    setToken(newToken);
    setCurrentUser(user);
    setLoading(false);
  }, []);

  useEffect(() => {
    const logoutReason = localStorage.getItem(LOGOUT_REASON_KEY);

    if (logoutReason) {
      showToast(
        logoutReason,
        isSessionErrorMessage(logoutReason) ? "error" : "success",
      );
      localStorage.removeItem(LOGOUT_REASON_KEY);
    }
  }, [token, showToast]);

  useEffect(() => {
    if (!token) return;

    let active = true;
    let currentAbort: AbortController | null = null;

    const refreshCurrentUser = async () => {
      currentAbort?.abort();
      const controller = new AbortController();
      currentAbort = controller;

      try {
        const data = await getCurrentUser(token, controller.signal);
        if (!active || controller.signal.aborted) return;
        if (!data.user) {
          clearSession("Your session ended. Please sign in again.", "/login");
          return;
        }
        hydratedTokenRef.current = token;
        setCurrentUser(data.user);
      } catch (error: any) {
        if (error?.name === "AbortError" || controller.signal.aborted) return;
        if (!isInvalidSessionError(error)) {
          console.error(error);
        }
        if (!active) return;
        clearSession("Your session ended. Please sign in again.", "/login");
      } finally {
        if (active && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    };

    // Skip redundant immediate /api/auth/me when login/register already returned the fresh user
    if (hydratedTokenRef.current !== token) {
      void refreshCurrentUser();
    } else {
      setLoading(false);
    }

    const handleStorage = (event: StorageEvent) => {
      if (event.key === "votex_profile_refresh") {
        void refreshCurrentUser();
      }
      if (event.key === "votex_force_logout_event") {
        clearSession("Session closed on another browser tab.");
        window.location.reload();
      }
    };

    window.addEventListener("storage", handleStorage);

    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel("votex_session_sync");
      channel.onmessage = (e) => {
        if (e.data?.type === "PROFILE_REFRESH") {
          void refreshCurrentUser();
        }
        if (e.data?.type === "LOGOUT") {
          clearSession(e.data.reason || "Session synchronized logout.");
          window.location.reload();
        }
      };
    } catch {
      // BroadcastChannel may not be available in all environments
    }

    return () => {
      active = false;
      currentAbort?.abort();
      window.removeEventListener("storage", handleStorage);
      if (channel) channel.close();
    };
  }, [token, clearSession]);

  useEffect(() => {
    if (currentUser) {
      const isComplete = Boolean(
        currentUser.isProfileComplete || currentUser.profileCompleted,
      );
      if (
        currentUser.role === "Voter" &&
        !isComplete &&
        currentPath !== "/complete-profile" &&
        currentPath !== "/profile/edit"
      ) {
        setCurrentPath("/complete-profile");
        return;
      }

      const authPages = new Set([
        "/",
        "/login",
        "/register",
        "/forgot_password",
        "/forgot-password",
        "/admin/login",
      ]);

      if (authPages.has(currentPath)) {
        setCurrentPath(getHomePath(currentUser));
      }
      return;
    }

    if (
      !loading &&
      /^(\/admin|\/voter|\/candidate|\/votexDashboard|\/complete-profile|\/profile\/edit)/.test(
        currentPath,
      )
    ) {
      setCurrentPath(
        currentPath.startsWith("/admin") ? "/admin/login" : "/login",
      );
    }
  }, [currentUser, currentPath, loading, setCurrentPath]);

  useEffect(() => {
    if (!token || !currentUser) {
      setPreferencesReady(false);
      lastSyncedThemeRef.current = null;
      return;
    }

    const controller = new AbortController();
    getUserPreferences(token, controller.signal)
      .then(({ preferences }) => {
        if (controller.signal.aborted) return;
        lastSyncedThemeRef.current = preferences.theme;
        setTheme(preferences.theme);
        setPreferencesReady(true);
      })
      .catch((err: any) => {
        if (err?.name !== "AbortError" && !controller.signal.aborted) {
          setPreferencesReady(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [token, currentUser?.id]);

  useEffect(() => {
    if (!token || !currentUser || !preferencesReady) return;
    if (lastSyncedThemeRef.current === theme) return;
    lastSyncedThemeRef.current = theme;
    void updateUserPreferences(token, { theme }).catch(() => undefined);
  }, [theme, token, currentUser?.id, preferencesReady]);

  const handleLogout = useCallback(() => {
    window.dispatchEvent(new CustomEvent("trigger_votex_logout_confirm"));
  }, []);

  const handleSessionLogout = useCallback(
    (reason?: string) => {
      clearSession(reason);
    },
    [clearSession],
  );

  const handleExpiredSession = useCallback(() => {
    clearSession("Your session expired. Please sign in again.", "/login");
  }, [clearSession]);

  const handleExtendSession = useCallback(async () => {
    if (token) {
      const data = await getCurrentUser(token);
      if (data.user) {
        setCurrentUser(data.user);
      }
    }
  }, [token]);

  const handleRegisterSubmit = async (event: React.FormEvent) => {
    event.preventDefault();

    if (regForm.password !== regForm.confirmPassword) {
      showToast("Passwords do not match.", "error");
      return;
    }

    if (!regForm.dob) {
      showToast("Please provide your Date of Birth.", "error");
      return;
    }

    const age = calculateAge(regForm.dob);
    if (age < 18) {
      showToast("You must be at least 18 years old to register.", "error");
      return;
    }

    if (!regForm.gender) {
      showToast("Please select your gender.", "error");
      return;
    }

    try {
      setLoading(true);
      const result = await registerAccount(regForm);
      try {
        localStorage.setItem("votex_account_created", "true");
      } catch {
        // ignore storage errors
      }

      if (result && result.token && result.user) {
        saveSession(result.token, result.user);
        showToast(
          "Account created successfully! Please complete your profile verification.",
        );
        setCurrentPath("/complete-profile");
      } else {
        showToast("Account created successfully. Please sign in.");
        setCurrentPath("/login");
      }

      setRegForm(emptyRegisterForm);
      setRegFaceImage("");
      setRegFaceTemplate(null);
    } catch (error: any) {
      const msg = getErrorMessage(error);
      showToast(msg, "error");
      const field = error?.field || error?.details?.field;
      if (field) {
        window.dispatchEvent(
          new CustomEvent("votex_registration_field_error", {
            detail: { field, message: msg },
          }),
        );
      }
    } finally {
      setLoading(false);
    }
  };

  const handleLoginSubmit = async (event: React.FormEvent) => {
    event.preventDefault();

    try {
      setLoading(true);
      const authResult = await loginAccount(loginForm);
      const user =
        authResult.user || (await getCurrentUser(authResult.token)).user;
      if (!user) {
        throw new Error("Your session ended. Please sign in again.");
      }
      showToast("Signed in successfully.");
      saveSession(authResult.token, user);
      setCurrentPath(getHomePath(user));
    } catch (error) {
      showToast(getErrorMessage(error), "error");
    } finally {
      setLoading(false);
    }
  };

  const handleForgotPasswordSubmit = async (event: React.FormEvent) => {
    event.preventDefault();

    try {
      setLoading(true);
      await requestPasswordReset(forgotForm.email);
      showToast("Reset code sent. Please check your email.");
      setForgotStep("verify");
    } catch (error) {
      showToast(getErrorMessage(error), "error");
    } finally {
      setLoading(false);
    }
  };

  const handleResetPasswordSubmit = async (event: React.FormEvent) => {
    event.preventDefault();

    try {
      setLoading(true);
      await resetPassword(forgotForm);
      showToast("Password changed. Please sign in.");
      setCurrentPath("/login");
      setForgotStep("request");
      setForgotForm(emptyForgotPasswordForm);
    } catch (error) {
      showToast(getErrorMessage(error), "error");
    } finally {
      setLoading(false);
    }
  };

  const showDevDispatchConsole =
    import.meta.env.DEV &&
    Boolean(token) &&
    Boolean(currentUser?.role && DISPATCH_ADMIN_ROLES.has(currentUser.role));

  return (
    <div className="relative flex min-h-screen flex-col bg-(--surface-page) font-sans leading-relaxed text-(--text-primary)">
      <Toast toast={toast} />

      <ErrorBoundary>
        <Suspense
          fallback={
            <main className="flex min-h-screen items-center justify-center bg-(--surface-page) text-sm font-semibold text-(--text-secondary)">
              Loading application…
            </main>
          }
        >
          {loading && token && !currentUser ? (
            <main className="flex min-h-screen items-center justify-center bg-(--surface-page) px-6 text-(--text-primary)">
              <div className="flex items-center gap-3 rounded-2xl border border-(--border-subtle) bg-(--surface-card) px-5 py-4 shadow-lg">
                <span className="h-5 w-5 animate-spin rounded-full border-2 border-emerald-500 border-t-transparent" />
                <span className="text-sm font-semibold">
                  Restoring your secure session…
                </span>
              </div>
            </main>
          ) : currentUser && token ? (
            currentUser.role === "Voter" && currentPath === "/profile/edit" ? (
              <EditProfile
                token={token}
                user={currentUser}
                onLogout={handleLogout}
                onUpdateComplete={(updatedUser) => {
                  setCurrentUser(updatedUser);
                }}
                setCurrentPath={setCurrentPath}
                theme={theme}
                setTheme={setTheme}
              />
            ) : currentUser.role === "Voter" &&
              ((!currentUser.isProfileComplete &&
                currentPath === "/complete-profile") ||
                !currentUser.isProfileComplete) ? (
              <CompleteProfile
                token={token}
                user={currentUser}
                onLogout={handleLogout}
                onComplete={(updatedUser) => {
                  const finalUser = {
                    ...currentUser,
                    ...(updatedUser || {}),
                    isProfileComplete: true,
                  };
                  setCurrentUser(finalUser);
                }}
                setCurrentPath={setCurrentPath}
                theme={theme}
                setTheme={setTheme}
              />
            ) : currentUser.role === "Voter" ? (
              <VoterDashboard
                token={token}
                user={currentUser}
                onLogout={handleLogout}
                onSessionExpired={handleExpiredSession}
                setCurrentPath={setCurrentPath}
                theme={theme}
                setTheme={setTheme}
              />
            ) : currentUser.role === "Candidate" ? (
              <CandidateDashboard
                token={token}
                user={currentUser}
                onLogout={handleLogout}
                theme={theme}
                setTheme={setTheme}
              />
            ) : [
                "Super Administrator",
                "Administrator",
                "Election Officer",
                "Moderator",
                "Verification Officer",
                "Support Staff",
                "FAQ Manager",
              ].includes(currentUser.role) ? (
              <AdminPanel
                token={token}
                onLogout={handleLogout}
                theme={theme}
                setTheme={setTheme}
              />
            ) : (
              <div className="min-h-screen flex items-center justify-center p-6 text-center">
                <div className="max-w-md rounded-2xl border border-rose-500/30 bg-slate-900 p-6 text-white space-y-3">
                  <h1 className="text-lg font-bold">Unauthorized Role</h1>
                  <p className="text-sm text-slate-300">
                    Your account role is not authorized to access this dashboard.
                  </p>
                  <button
                    type="button"
                    onClick={() =>
                      clearSession(
                        "Signed out due to unrecognized role.",
                        "/login",
                      )
                    }
                    className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white"
                  >
                    Return to Sign In
                  </button>
                </div>
              </div>
            )
          ) : currentPath === "/admin/login" ? (
            <AdminLoginPage
              currentPath={currentPath}
              setCurrentPath={setCurrentPath}
              theme={theme}
              setTheme={setTheme}
              onAdminAuthenticated={(newToken, user) => {
                saveSession(newToken, user);
                setCurrentPath("/admin");
              }}
            />
          ) : currentPath === "/login" ? (
            <LoginPage
              setCurrentPath={setCurrentPath}
              loading={loading}
              loginForm={loginForm}
              setLoginForm={setLoginForm}
              handleLoginSubmit={handleLoginSubmit}
              theme={theme}
              setTheme={setTheme}
            />
          ) : currentPath === "/register" ? (
            <RegisterPage
              setCurrentPath={setCurrentPath}
              loading={loading}
              regForm={regForm}
              setRegForm={setRegForm}
              regFaceImage={regFaceImage}
              setRegFaceImage={setRegFaceImage}
              regFaceTemplate={regFaceTemplate}
              setRegFaceTemplate={setRegFaceTemplate}
              handleRegisterSubmit={handleRegisterSubmit}
              theme={theme}
              setTheme={setTheme}
            />
          ) : currentPath === "/forgot_password" ||
            currentPath === "/forgot-password" ? (
            <ForgotPasswordPage
              setCurrentPath={setCurrentPath}
              loading={loading}
              forgotForm={forgotForm}
              setForgotForm={setForgotForm}
              forgotStep={forgotStep}
              setForgotStep={setForgotStep}
              handleForgotPasswordSubmit={handleForgotPasswordSubmit}
              handleResetPasswordSubmit={handleResetPasswordSubmit}
              theme={theme}
              setTheme={setTheme}
            />
          ) : (
            <PublicLanding
              currentPath={currentPath}
              setCurrentPath={setCurrentPath}
              loading={loading}
              loginForm={loginForm}
              setLoginForm={setLoginForm}
              handleLoginSubmit={handleLoginSubmit}
              regForm={regForm}
              setRegForm={setRegForm}
              regFaceImage={regFaceImage}
              setRegFaceImage={setRegFaceImage}
              regFaceTemplate={regFaceTemplate}
              setRegFaceTemplate={setRegFaceTemplate}
              handleRegisterSubmit={handleRegisterSubmit}
              forgotForm={forgotForm}
              setForgotForm={setForgotForm}
              forgotStep={forgotStep}
              setForgotStep={setForgotStep}
              handleForgotPasswordSubmit={handleForgotPasswordSubmit}
              handleResetPasswordSubmit={handleResetPasswordSubmit}
              theme={theme}
              setTheme={setTheme}
            />
          )}
        </Suspense>
      </ErrorBoundary>

      {token && (
        <Suspense fallback={null}>
          <SessionManager
            token={token}
            userRole={currentUser?.role}
            theme={theme}
            setTheme={setTheme}
            onLogout={handleSessionLogout}
            onExtendSession={handleExtendSession}
          />
        </Suspense>
      )}

      {showDevDispatchConsole && (
        <Suspense fallback={null}>
          <NotificationConsole userRole={currentUser?.role ?? ""} />
        </Suspense>
      )}
    </div>
  );
}
