import { ApiError, buildApiUrl, parseRetryAfterMs } from "../services/apiClient";

export interface FetchCacheConfig {
  ttlMs?: number;
  forceRefresh?: boolean;
  /** Maximum automatic retries for transient 429/503 errors (default 0: fail fast & respect cooldown) */
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** Maximum Retry-After duration eligible for automatic retry; longer cooldowns fail immediately */
  maxAutoRetryDelayMs?: number;
}

interface CacheEntry<T> {
  data: T;
  expiry: number;
  updatedAt: number;
}

interface InFlightEntry<T> {
  promise: Promise<T>;
  controller: AbortController;
  subscribers: number;
}

interface RateLimitState {
  until: number;
  consecutiveHits: number;
}

const MAX_CACHE_ENTRIES = 120;
const cache = new Map<string, CacheEntry<any>>();
const inFlightRequests = new Map<string, InFlightEntry<any>>();
const rateLimitStates = new Map<string, RateLimitState>();

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function normalizeEndpointPath(url: string): string {
  try {
    const parsed = new URL(url, "http://localhost");
    return parsed.pathname;
  } catch {
    return url.split("?")[0] || url;
  }
}

function serializeHeadersForKey(headers?: HeadersInit): string {
  if (!headers) return "";
  const normalized = new Headers(headers);
  const pairs: string[] = [];
  normalized.forEach((value, key) => {
    const lower = key.toLowerCase();
    // Scope cache key by auth identity & accept header without leaking unrelated headers
    if (lower === "authorization" || lower === "accept" || lower === "accept-language") {
      pairs.push(`${lower}=${value}`);
    }
  });
  pairs.sort();
  return pairs.join("&");
}

function buildCacheKey(url: string, headers?: HeadersInit): string {
  return `${url}::${serializeHeadersForKey(headers)}`;
}

function evictOldestIfNeeded(): void {
  if (cache.size < MAX_CACHE_ENTRIES) return;
  const now = Date.now();
  for (const [key, entry] of cache.entries()) {
    if (entry.expiry <= now) {
      cache.delete(key);
    }
  }
  while (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

export function computeBackoffDelayMs(
  attempt: number,
  options: {
    baseMs?: number;
    maxMs?: number;
    retryAfterMs?: number;
    random?: () => number;
  } = {},
): number {
  const {
    baseMs = 1000,
    maxMs = 60_000,
    retryAfterMs,
    random = Math.random,
  } = options;

  const jitterFactor = Math.max(0, Math.min(1, random()));
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    // Respect server Retry-After plus small desynchronizing jitter (up to 15%, capped at 2.5s)
    const jitter = Math.round(Math.min(2500, Math.max(250, retryAfterMs * 0.15)) * jitterFactor);
    return Math.min(maxMs, retryAfterMs + jitter);
  }

  const exponential = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt)));
  // Equal-jitter backoff: [exp/2, exp] avoids zero-delay thundering herds
  return Math.round(exponential * 0.5 + exponential * 0.5 * jitterFactor);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function getEndpointCooldownMs(url: string): number {
  const endpoint = normalizeEndpointPath(url);
  const state = rateLimitStates.get(endpoint);
  if (!state) return 0;
  const remaining = state.until - Date.now();
  if (remaining <= 0) {
    rateLimitStates.delete(endpoint);
    return 0;
  }
  return remaining;
}

function recordRateLimitHit(url: string, retryAfterMs?: number): number {
  const endpoint = normalizeEndpointPath(url);
  const prev = rateLimitStates.get(endpoint);
  const consecutiveHits = (prev?.consecutiveHits ?? 0) + 1;
  const delayMs = computeBackoffDelayMs(consecutiveHits - 1, {
    baseMs: 5000,
    maxMs: 120_000,
    retryAfterMs,
  });
  const until = Date.now() + delayMs;
  rateLimitStates.set(endpoint, { until, consecutiveHits });
  return delayMs;
}

function clearRateLimitHit(url: string): void {
  const endpoint = normalizeEndpointPath(url);
  rateLimitStates.delete(endpoint);
}

function attachCallerSignal<T>(
  entry: InFlightEntry<T>,
  callerSignal?: AbortSignal | null,
): Promise<T> {
  if (callerSignal?.aborted) {
    return Promise.reject(createAbortError());
  }

  entry.subscribers += 1;
  let settled = false;

  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      if (settled) return;
      settled = true;
      callerSignal?.removeEventListener("abort", onAbort);
      entry.subscribers = Math.max(0, entry.subscribers - 1);
      if (entry.subscribers === 0 && !entry.controller.signal.aborted) {
        entry.controller.abort();
      }
    };

    const onAbort = () => {
      cleanup();
      reject(createAbortError());
    };

    callerSignal?.addEventListener("abort", onAbort, { once: true });

    entry.promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          callerSignal?.removeEventListener("abort", onAbort);
          entry.subscribers = Math.max(0, entry.subscribers - 1);
          resolve(value);
        }
      },
      (error) => {
        if (!settled) {
          settled = true;
          callerSignal?.removeEventListener("abort", onAbort);
          entry.subscribers = Math.max(0, entry.subscribers - 1);
          reject(error);
        }
      },
    );
  });
}

async function executeNetworkRequest<T>(
  url: string,
  options: RequestInit,
  config: Required<
    Pick<
      FetchCacheConfig,
      "maxRetries" | "baseBackoffMs" | "maxBackoffMs" | "maxAutoRetryDelayMs"
    >
  >,
): Promise<T> {
  const resolvedUrl = buildApiUrl(url);
  const signal = options.signal ?? undefined;

  let attempt = 0;
  while (true) {
    if (signal?.aborted) {
      throw createAbortError();
    }

    const res = await fetch(resolvedUrl, options);
    const data = await res.json().catch(() => ({}));

    if (res.ok) {
      clearRateLimitHit(url);
      return data as T;
    }

    const retryAfterMs = parseRetryAfterMs(
      res.headers.get("retry-after"),
      (data as any)?.retryAfter,
    );

    if (res.status === 429) {
      const cooldownMs = recordRateLimitHit(url, retryAfterMs);
      const retrySec = Math.ceil(cooldownMs / 1000);
      if (attempt < config.maxRetries && cooldownMs <= config.maxAutoRetryDelayMs) {
        attempt += 1;
        await sleepWithAbort(cooldownMs, signal);
        continue;
      }
      throw new ApiError(
        (data as any)?.message ||
          (data as any)?.error ||
          `Too many requests. Please wait ${retrySec}s before retrying.`,
        429,
        data,
        retrySec,
        cooldownMs,
      );
    }

    const isTransientServerError =
      res.status === 502 || res.status === 503 || res.status === 504;
    if (isTransientServerError && attempt < config.maxRetries) {
      const delayMs = computeBackoffDelayMs(attempt, {
        baseMs: config.baseBackoffMs,
        maxMs: config.maxBackoffMs,
        retryAfterMs,
      });
      if (delayMs <= config.maxAutoRetryDelayMs) {
        attempt += 1;
        await sleepWithAbort(delayMs, signal);
        continue;
      }
    }

    const retryAfter =
      retryAfterMs !== undefined ? Math.ceil(retryAfterMs / 1000) : undefined;
    throw new ApiError(
      (data as any)?.error ||
        (data as any)?.message ||
        `Request failed with status ${res.status}`,
      res.status,
      data,
      retryAfter,
      retryAfterMs,
    );
  }
}

export async function fetchWithCache<T>(
  url: string,
  options?: RequestInit,
  ttlMsOrConfig: number | FetchCacheConfig = 15000,
): Promise<T> {
  const config: FetchCacheConfig =
    typeof ttlMsOrConfig === "number" ? { ttlMs: ttlMsOrConfig } : ttlMsOrConfig;

  const ttlMs = config.ttlMs ?? 15000;
  const forceRefresh = config.forceRefresh ?? false;
  const retryConfig = {
    maxRetries: Math.max(0, Math.min(3, config.maxRetries ?? 0)),
    baseBackoffMs: config.baseBackoffMs ?? 1000,
    maxBackoffMs: config.maxBackoffMs ?? 30_000,
    maxAutoRetryDelayMs: config.maxAutoRetryDelayMs ?? 10_000,
  };

  const method = (options?.method || "GET").toUpperCase();

  // Never cache mutating requests; still parse errors & respect Retry-After
  if (method !== "GET") {
    return executeNetworkRequest<T>(url, options || {}, retryConfig);
  }

  const callerSignal = options?.signal;
  if (callerSignal?.aborted) {
    throw createAbortError();
  }

  const cacheKey = buildCacheKey(url, options?.headers);
  const now = Date.now();

  // 1. Return valid cached response immediately (zero network roundtrip)
  if (!forceRefresh) {
    const cached = cache.get(cacheKey);
    if (cached && cached.expiry > now) {
      return cached.data as T;
    }
  }

  // 2. Respect active HTTP 429 cooldown for this endpoint (prevents retry storms)
  const cooldownRemainingMs = getEndpointCooldownMs(url);
  if (cooldownRemainingMs > 0) {
    const retrySec = Math.ceil(cooldownRemainingMs / 1000);
    throw new ApiError(
      `Endpoint temporarily rate limited. Please retry in ${retrySec}s.`,
      429,
      { rateLimited: true, retryAfter: retrySec },
      retrySec,
      cooldownRemainingMs,
    );
  }

  // 3. Deduplicate simultaneous identical in-flight requests across components / StrictMode
  const existing = inFlightRequests.get(cacheKey);
  if (existing && !existing.controller.signal.aborted) {
    return attachCallerSignal<T>(existing, callerSignal);
  }

  const sharedController = new AbortController();
  const { signal: _callerSig, ...restOptions } = options || {};
  const sharedOptions: RequestInit = {
    ...restOptions,
    signal: sharedController.signal,
  };

  const entry: InFlightEntry<T> = {
    controller: sharedController,
    subscribers: 0,
    promise: (async () => {
      try {
        const data = await executeNetworkRequest<T>(url, sharedOptions, retryConfig);
        if (ttlMs > 0) {
          evictOldestIfNeeded();
          cache.set(cacheKey, {
            data,
            expiry: Date.now() + ttlMs,
            updatedAt: Date.now(),
          });
        }
        return data;
      } finally {
        if (inFlightRequests.get(cacheKey)?.controller === sharedController) {
          inFlightRequests.delete(cacheKey);
        }
      }
    })(),
  };

  inFlightRequests.set(cacheKey, entry);
  return attachCallerSignal<T>(entry, callerSignal);
}

export function invalidateCache(urlPattern?: string | RegExp): void {
  if (!urlPattern) {
    cache.clear();
    return;
  }

  const regex = typeof urlPattern === "string" ? new RegExp(urlPattern) : urlPattern;
  for (const key of cache.keys()) {
    if (regex.test(key)) {
      cache.delete(key);
    }
  }
}

export function clearApiCacheState(): void {
  cache.clear();
  for (const entry of inFlightRequests.values()) {
    entry.controller.abort();
  }
  inFlightRequests.clear();
  rateLimitStates.clear();
}

export function setCacheData<T>(
  url: string,
  data: T,
  ttlMs: number = 15000,
  headers?: HeadersInit,
): void {
  evictOldestIfNeeded();
  const cacheKey = buildCacheKey(url, headers);
  cache.set(cacheKey, {
    data,
    expiry: Date.now() + ttlMs,
    updatedAt: Date.now(),
  });
}
