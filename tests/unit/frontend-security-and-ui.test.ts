import { describe, it, expect, vi, afterEach } from "vitest";
import { sanitizeDocumentUrl } from "../../src/components/dashboard/DocumentViewerModal.tsx";
import {
  escapeHtml,
  getRejectionNotificationEmail,
  getWelcomeEmail,
} from "../../src/services/emailTemplates.js";
import { requestJson } from "../../src/services/apiClient.js";
import { castVote } from "../../src/services/electionService.js";

describe("Frontend Security & Reliability Utilities", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks XSS / dangerous protocols in DocumentViewerModal sanitizeDocumentUrl", () => {
    expect(sanitizeDocumentUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeDocumentUrl("JAVASCRIPT:alert(1)")).toBeNull();
    expect(sanitizeDocumentUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeDocumentUrl("data:image/svg+xml;base64,PHN2Zz4=")).toBeNull();
    expect(sanitizeDocumentUrl("https://cdn.example.com/id.png")).toBe(
      "https://cdn.example.com/id.png",
    );
    expect(sanitizeDocumentUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );
    expect(sanitizeDocumentUrl("blob:https://votex.gov/abc-123")).toBe(
      "blob:https://votex.gov/abc-123",
    );
    expect(sanitizeDocumentUrl("/uploads/doc.jpg")).toBe("/uploads/doc.jpg");
  });

  it("escapes HTML and blocks unsafe action URLs in email templates", () => {
    expect(escapeHtml(`<script>alert("x")</script>`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;",
    );

    const rej = getRejectionNotificationEmail(
      `<img src=x onerror=alert(1)>`,
      `<script>steal()</script>`,
    );
    expect(rej.html).not.toContain("<script>steal()</script>");
    expect(rej.html).not.toContain("<img src=x onerror=alert(1)>");
    expect(rej.html).toContain("&lt;script&gt;steal()&lt;/script&gt;");

    const welcome = getWelcomeEmail(
      "Citizen One",
      "cit1",
      "javascript:alert(document.cookie)",
    );
    expect(welcome.html).not.toContain('href="javascript:');
  });

  it("never injects x-votex-dev-bypass or x-votex-dev-user headers in apiClient", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await requestJson("/api/health");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(headers.get("x-votex-dev-bypass")).toBeNull();
    expect(headers.get("x-votex-dev-user")).toBeNull();
  });

  it("rejects honestly instead of fabricating fake vote receipts on network error", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));

    await expect(
      castVote("fake-jwt", {
        electionId: "elec_1",
        candidateId: "cand_1",
        faceVerificationId: "fv_1",
      }),
    ).rejects.toThrow(/Failed to fetch/);
  });
});
