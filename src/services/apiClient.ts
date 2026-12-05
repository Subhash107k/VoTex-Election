export function parseRetryAfterMs(
  retryAfterHeader: string | null | undefined,
  bodyRetryAfterSec?: unknown,
): number | undefined {
  if (retryAfterHeader) {
    const trimmed = retryAfterHeader.trim();
    const numericSec = Number(trimmed);
    if (Number.isFinite(numericSec) && numericSec >= 0) {
      return Math.round(numericSec * 1000);
    }
    const parsedDate = Date.parse(trimmed);
    if (!Number.isNaN(parsedDate)) {
      return Math.max(0, parsedDate - Date.now());
    }
  }

  if (bodyRetryAfterSec !== undefined && bodyRetryAfterSec !== null) {
    const numericBody = Number(bodyRetryAfterSec);
    if (Number.isFinite(numericBody) && numericBody >= 0) {
      return Math.round(numericBody * 1000);
    }
  }

  return undefined;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  field?: string;
  retryAfter?: number;
  retryAfterMs?: number;
  details: unknown;

  constructor(
    message: string,
    status: number,
    details?: any,
    retryAfter?: number,
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.details = details;
    this.retryAfter = retryAfter;
    this.retryAfterMs =
      retryAfterMs ?? (retryAfter !== undefined ? retryAfter * 1000 : undefined);

    if (details && typeof details === "object") {
      this.code = details.code;
      this.field = details.field;
      if (this.retryAfter === undefined && details.retryAfter !== undefined) {
        const parsed = Number(details.retryAfter);
        if (Number.isFinite(parsed) && parsed >= 0) {
          this.retryAfter = parsed;
          this.retryAfterMs = this.retryAfterMs ?? Math.round(parsed * 1000);
        }
      }
    }
  }
}

type ApiResponseBody<T> = T & {
  error?: string;
  message?: string;
  retryAfter?: number;
};

const getConfiguredApiBaseUrl = () => {
  const importMetaEnv = (
    import.meta as ImportMeta & { env?: Record<string, string | undefined> }
  ).env;
  const envApiBaseUrl =
    importMetaEnv?.VITE_API_BASE_URL ||
    importMetaEnv?.VITE_API_URL ||
    (typeof process !== "undefined" && process.env
      ? process.env.VITE_API_BASE_URL || process.env.VITE_API_URL || ""
      : "");

  if (envApiBaseUrl) return envApiBaseUrl.replace(/\/$/, "");
  return "";
};

export function buildApiUrl(path: string): string {
  if (!path) return path;
  if (/^https?:\/\//i.test(path) || path.startsWith("//")) {
    return path;
  }

  const baseUrl = getConfiguredApiBaseUrl();
  if (!baseUrl) {
    return path;
  }

  return `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
}

export async function requestJson<T>(
  url: string,
  options: RequestInit = {},
): Promise<ApiResponseBody<T>> {
  const headers = new Headers(options.headers || {});
  options = { ...options, headers };

  const response = await fetch(buildApiUrl(url), options);
  const data = (await response.json().catch(() => ({}))) as ApiResponseBody<T>;

  if (!response.ok) {
    const retryAfterMs = parseRetryAfterMs(
      response.headers.get("retry-after"),
      data.retryAfter,
    );
    const retryAfter =
      retryAfterMs !== undefined ? Math.ceil(retryAfterMs / 1000) : undefined;
    throw new ApiError(
      data.message || data.error || "Something went wrong. Please try again.",
      response.status,
      data,
      retryAfter,
      retryAfterMs,
    );
  }

  return data;
}

export function getApiErrorMessage(
  err: unknown,
  fallback: string = "Operation failed. Please try again.",
): string {
  if (!err) return fallback;
  const anyErr = err as any;
  if (anyErr?.status === 429) {
    const waitSec = anyErr?.retryAfter
      ? ` Please wait ${anyErr.retryAfter}s before retrying.`
      : " Please wait a moment before trying again.";
    return `Too many requests.${waitSec}`;
  }
  if (anyErr?.data?.message && typeof anyErr.data.message === "string") {
    return anyErr.data.message;
  }
  if (
    anyErr?.message &&
    typeof anyErr.message === "string" &&
    !anyErr.message.startsWith("VERIFICATION_ERROR") &&
    !anyErr.message.startsWith("ERR_")
  ) {
    return anyErr.message;
  }
  if (anyErr?.data?.error && typeof anyErr.data.error === "string") {
    return anyErr.data.error;
  }
  if (anyErr?.status === 403) {
    return "Verification or access denied. Please re-verify your identity.";
  }
  if (anyErr?.status === 409) {
    return "You have already voted in this election.";
  }
  if (anyErr?.status === 401) {
    return "Session expired. Please log in again.";
  }
  return fallback;
}

export function jsonRequestOptions(
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  body?: unknown,
): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

export function authHeader(token: string | null): HeadersInit {
  return token ? { Authorization: `Bearer ${token}` } : {};
}
