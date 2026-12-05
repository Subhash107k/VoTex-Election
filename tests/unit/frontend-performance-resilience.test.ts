import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import {
  clearApiCacheState,
  computeBackoffDelayMs,
  fetchWithCache,
  getEndpointCooldownMs,
} from "../../src/utils/apiCache.ts";
import { ApiError, parseRetryAfterMs } from "../../src/services/apiClient.ts";
import { canAccessDispatchConsole } from "../../src/components/dashboard/NotificationConsole.tsx";
import {
  clearFaceModules,
  getFaceModuleStatus,
  isFaceApiModelsLoaded,
  isFaceDetectionAvailable,
  loadFaceApiModels,
  loadTensorflowFaceModules,
} from "../../src/services/tensorflow.ts";

describe("Frontend Performance, Caching, 429 Resilience & Lazy Biometrics", () => {
  beforeEach(() => {
    clearApiCacheState();
    clearFaceModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearApiCacheState();
  });

  it("deduplicates simultaneous identical GET requests and serves TTL cache hits", async () => {
    let resolveFetch!: (value: Response) => void;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const p1 = fetchWithCache<{ count: number }>("/api/public/stats", undefined, 30_000);
    const p2 = fetchWithCache<{ count: number }>("/api/public/stats", undefined, 30_000);
    const p3 = fetchWithCache<{ count: number }>("/api/public/stats", undefined, 30_000);

    expect(fetchSpy).toHaveBeenCalledTimes(1);

    resolveFetch(
      new Response(JSON.stringify({ count: 42 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const results = await Promise.all([p1, p2, p3]);
    expect(results).toEqual([{ count: 42 }, { count: 42 }, { count: 42 }]);

    // Subsequent call within TTL hits shared cache with zero network requests
    const cached = await fetchWithCache<{ count: number }>("/api/public/stats", undefined, 30_000);
    expect(cached).toEqual({ count: 42 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("isolates cached GET responses by Authorization header", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ user: "alice" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ user: "bob" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

    const alice = await fetchWithCache<{ user: string }>(
      "/api/profile/my-profile",
      { headers: new Headers({ Authorization: "Bearer token-alice" }) },
      30_000,
    );
    const bob = await fetchWithCache<{ user: string }>(
      "/api/profile/my-profile",
      { headers: new Headers({ Authorization: "Bearer token-bob" }) },
      30_000,
    );

    expect(alice.user).toBe("alice");
    expect(bob.user).toBe("bob");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("cancels obsolete requests with AbortController while keeping active shared subscribers alive", async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (value: Response) => void;

    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve, reject) => {
        resolveFetch = resolve;
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });

    const c1 = new AbortController();
    const c2 = new AbortController();

    const p1 = fetchWithCache<{ ok: boolean }>("/api/elections", { signal: c1.signal }, 15_000);
    const p2 = fetchWithCache<{ ok: boolean }>("/api/elections", { signal: c2.signal }, 15_000);

    // Aborting only caller 1 rejects p1 without aborting shared network fetch for caller 2
    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    expect(capturedSignal?.aborted).toBe(false);

    resolveFetch(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(p2).resolves.toEqual({ ok: true });

    // When the sole subscriber aborts, the underlying fetch signal aborts immediately
    const c3 = new AbortController();
    const p3 = fetchWithCache<{ ok: boolean }>("/api/faqs", { signal: c3.signal }, 15_000);
    c3.abort();
    await expect(p3).rejects.toMatchObject({ name: "AbortError" });
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("respects HTTP 429 Retry-After headers and blocks retry storms during cooldown", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "Too many requests" }), {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": "30",
        },
      }),
    );

    await expect(
      fetchWithCache("/api/system/dispatches", undefined, 10_000),
    ).rejects.toBeInstanceOf(ApiError);

    expect(getEndpointCooldownMs("/api/system/dispatches")).toBeGreaterThan(25_000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Subsequent call during cooldown fails fast without firing another network request
    await expect(
      fetchWithCache("/api/system/dispatches", undefined, 10_000),
    ).rejects.toMatchObject({ status: 429 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("parses numeric and HTTP-date Retry-After headers and applies jittered exponential backoff", () => {
    expect(parseRetryAfterMs("45")).toBe(45_000);

    const futureDate = new Date(Date.now() + 20_000).toUTCString();
    const parsedDateMs = parseRetryAfterMs(futureDate);
    expect(parsedDateMs).toBeDefined();
    expect(parsedDateMs!).toBeGreaterThan(15_000);
    expect(parsedDateMs!).toBeLessThanOrEqual(21_000);

    const b0 = computeBackoffDelayMs(0, { baseMs: 1000, maxMs: 30_000, random: () => 0.5 });
    const b1 = computeBackoffDelayMs(1, { baseMs: 1000, maxMs: 30_000, random: () => 0.5 });
    const b2 = computeBackoffDelayMs(2, { baseMs: 1000, maxMs: 30_000, random: () => 0.5 });
    expect(b0).toBe(750);
    expect(b1).toBe(1500);
    expect(b2).toBe(3000);

    // Respects Retry-After floor plus jitter
    const retryWait = computeBackoffDelayMs(0, {
      retryAfterMs: 10_000,
      maxMs: 60_000,
      random: () => 1,
    });
    expect(retryWait).toBeGreaterThanOrEqual(10_000);
    expect(retryWait).toBeLessThanOrEqual(12_500);
  });

  it("restricts NotificationConsole strictly to authorized Administrator roles", () => {
    expect(canAccessDispatchConsole("")).toBe(false);
    expect(canAccessDispatchConsole(undefined)).toBe(false);
    expect(canAccessDispatchConsole("Voter")).toBe(false);
    expect(canAccessDispatchConsole("Candidate")).toBe(false);
    expect(canAccessDispatchConsole("Moderator")).toBe(false);
    expect(canAccessDispatchConsole("Support Staff")).toBe(false);
    expect(canAccessDispatchConsole("Administrator")).toBe(true);
    expect(canAccessDispatchConsole("Super Administrator")).toBe(true);
  });

  it("keeps TensorFlow and Face-API uninitialized on import and honors AbortSignal cancellation", async () => {
    expect(isFaceDetectionAvailable()).toBe(false);
    expect(isFaceApiModelsLoaded()).toBe(false);
    expect(getFaceModuleStatus().backend).toBe("none");

    const abortedController = new AbortController();
    abortedController.abort();

    await expect(
      loadTensorflowFaceModules({ signal: abortedController.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(
      loadFaceApiModels({ signal: abortedController.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });

    // Still uninitialized after aborted calls
    expect(isFaceDetectionAvailable()).toBe(false);
    expect(isFaceApiModelsLoaded()).toBe(false);
  });
});
