import React, { useEffect, useState, type ReactNode } from "react";
import { authHeader, buildApiUrl } from "../../services/apiClient";

const RASTER_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

function getImageRequestPath(source: string): string | null {
  const trimmed = source.trim();
  if (!trimmed) return null;
  if (/^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }

    if (typeof window !== "undefined" && parsed.origin === window.location.origin) {
      return `${parsed.pathname}${parsed.search}`;
    }

    return `/api/image-proxy?url=${encodeURIComponent(parsed.toString())}`;
  } catch {
    return null;
  }
}

export default function AuthenticatedImage({
  src,
  token,
  alt,
  className,
  fallback,
  onUnauthorized,
}: {
  src: string;
  token?: string | null;
  alt: string;
  className: string;
  fallback: ReactNode;
  onUnauthorized?: () => void;
}) {
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const requestPath = getImageRequestPath(src);
    const controller = new AbortController();
    let objectUrl: string | null = null;

    setImageUrl(null);
    setFailed(false);

    if (!requestPath) {
      setFailed(true);
      return () => controller.abort();
    }

    if (requestPath.startsWith("data:image/")) {
      setImageUrl(requestPath);
      return () => controller.abort();
    }

    if (!token) {
      setFailed(true);
      return () => controller.abort();
    }

    const loadImage = async () => {
      try {
        const response = await fetch(buildApiUrl(requestPath), {
          headers: authHeader(token),
          signal: controller.signal,
        });
        if (response.status === 401) {
          onUnauthorized?.();
          setFailed(true);
          return;
        }
        if (!response.ok) {
          throw new Error(`Image request failed with status ${response.status}`);
        }

        const contentType = (response.headers.get("content-type") || "")
          .split(";")[0]
          .trim()
          .toLowerCase();
        if (!RASTER_IMAGE_TYPES.has(contentType)) {
          throw new Error("Image response type is not permitted");
        }

        const imageBlob = await response.blob();
        if (imageBlob.size === 0 || controller.signal.aborted) {
          throw new Error("Image response was empty");
        }
        objectUrl = URL.createObjectURL(imageBlob);
        setImageUrl(objectUrl);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    };

    void loadImage();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [src, token, onUnauthorized]);

  if (failed || !imageUrl) return <>{fallback}</>;

  return (
    <img
      src={imageUrl}
      alt={alt}
      className={className}
      onError={() => setFailed(true)}
    />
  );
}
