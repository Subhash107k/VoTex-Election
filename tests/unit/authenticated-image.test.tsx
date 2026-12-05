/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import AuthenticatedImage from "../../src/components/common/AuthenticatedImage";

const createObjectUrlDescriptor = Object.getOwnPropertyDescriptor(
  URL,
  "createObjectURL",
);
const revokeObjectUrlDescriptor = Object.getOwnPropertyDescriptor(
  URL,
  "revokeObjectURL",
);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (createObjectUrlDescriptor) {
    Object.defineProperty(URL, "createObjectURL", createObjectUrlDescriptor);
  } else {
    Reflect.deleteProperty(URL, "createObjectURL");
  }
  if (revokeObjectUrlDescriptor) {
    Object.defineProperty(URL, "revokeObjectURL", revokeObjectUrlDescriptor);
  } else {
    Reflect.deleteProperty(URL, "revokeObjectURL");
  }
});

describe("AuthenticatedImage", () => {
  it("uses the bearer token to fetch the proxy image and does not refetch on rerender", async () => {
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:avatar"),
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Blob(["avatar"], { type: "image/png" }), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      }),
    );
    const onUnauthorized = vi.fn();
    const props = {
      src: "https://ui-avatars.com/api/?name=Voter+1",
      token: "test-access-token",
      alt: "Voter One",
      className: "avatar",
      fallback: <span>Voter initials</span>,
      onUnauthorized,
    };

    const view = render(<AuthenticatedImage {...props} />);
    await screen.findByRole("img", { name: "Voter One" });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [requestUrl, requestInit] = fetchSpy.mock.calls[0];
    expect(String(requestUrl)).toBe(
      `/api/image-proxy?url=${encodeURIComponent(props.src)}`,
    );
    expect(new Headers(requestInit?.headers).get("authorization")).toBe(
      "Bearer test-access-token",
    );

    view.rerender(<AuthenticatedImage {...props} />);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("falls back and reports expired authentication once without retrying", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "Invalid or expired access token" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const onUnauthorized = vi.fn();

    render(
      <AuthenticatedImage
        src="/api/image-proxy?url=https%3A%2F%2Fui-avatars.com%2Fapi%2F"
        token="expired-access-token"
        alt="Voter One"
        className="avatar"
        fallback={<span>Voter initials</span>}
        onUnauthorized={onUnauthorized}
      />,
    );

    await waitFor(() => {
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Voter initials")).toBeTruthy();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("uses a fallback for invalid and missing image URLs without making a request", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const view = render(
      <AuthenticatedImage
        src="javascript:alert(1)"
        token="test-access-token"
        alt="Voter One"
        className="avatar"
        fallback={<span>Voter initials</span>}
      />,
    );

    expect(screen.getByText("Voter initials")).toBeTruthy();
    view.rerender(
      <AuthenticatedImage
        src=""
        token="test-access-token"
        alt="Voter One"
        className="avatar"
        fallback={<span>Voter initials</span>}
      />,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
