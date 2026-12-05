import crypto from "crypto";
import sharp, { type Stats } from "sharp";
import { ModelRegistryService } from "./modelRegistry.service.js";

export interface SanitizedFrame {
  index: number;
  mimeType: "image/jpeg";
  width: number;
  height: number;
  byteLength: number;
  /** SHA-256 of canonical post-sharp stripped JPEG bytes (immune to EXIF/COM edits) */
  sha256: string;
  /** SHA-256 of decoded raw RGB pixel buffer (immune to container/re-encode metadata edits) */
  pixelSha256: string;
  sanitizedBuffer: Buffer;
  meanLuminance: number;
  stdDevLuminance: number;
}

export interface FrameSanitizationResult {
  frames: SanitizedFrame[];
  bundleSha256: string;
  pixelBundleSha256: string;
  allFramesIdentical: boolean;
  totalBytes: number;
}

const MAX_INPUT_PIXELS = 4096 * 4096;

function hasValidMagicBytes(buf: Buffer, mime: "image/jpeg" | "image/webp"): boolean {
  if (mime === "image/jpeg") {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === "image/webp") {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  return false;
}

function parseDataUri(
  raw: unknown,
  maxFrameBytes: number,
  frameIndex: number,
): { mime: "image/jpeg" | "image/webp"; buffer: Buffer } {
  if (typeof raw !== "string" || !raw.startsWith("data:image/")) {
    throw Object.assign(new Error("Frame must be a base64 JPEG or WebP data URI."), {
      status: 400,
      code: "INVALID_FRAME_FORMAT",
    });
  }

  const commaIdx = raw.indexOf(",");
  if (commaIdx < 0 || commaIdx > 64) {
    throw Object.assign(new Error("Malformed image data URI header."), {
      status: 400,
      code: "INVALID_FRAME_FORMAT",
    });
  }

  const header = raw.slice(0, commaIdx);
  const headerMatch = header.match(/^data:(image\/(?:jpeg|jpg|webp));base64$/);
  if (!headerMatch) {
    throw Object.assign(
      new Error("Unsupported image MIME type. Only JPEG and WebP frames are accepted."),
      { status: 400, code: "UNSUPPORTED_FRAME_MIME" },
    );
  }

  const b64Part = raw.slice(commaIdx + 1);
  // Pre-decode byte budget check BEFORE allocating Buffer.from() to prevent memory DoS
  const estimatedDecodedBytes = Math.ceil((b64Part.length * 3) / 4);
  if (estimatedDecodedBytes > maxFrameBytes) {
    throw Object.assign(
      new Error(
        `Frame #${frameIndex + 1} exceeds maximum size limit (${maxFrameBytes} bytes).`,
      ),
      { status: 413, code: "FRAME_TOO_LARGE" },
    );
  }

  if (!/^[A-Za-z0-9+/=]+$/.test(b64Part)) {
    throw Object.assign(new Error("Frame contains invalid base64 payload characters."), {
      status: 400,
      code: "INVALID_FRAME_FORMAT",
    });
  }

  const normalizedMime: "image/jpeg" | "image/webp" =
    headerMatch[1] === "image/webp" ? "image/webp" : "image/jpeg";
  const buffer = Buffer.from(b64Part, "base64");
  if (buffer.length > maxFrameBytes) {
    throw Object.assign(
      new Error(
        `Frame #${frameIndex + 1} exceeds maximum size limit (${maxFrameBytes} bytes).`,
      ),
      { status: 413, code: "FRAME_TOO_LARGE" },
    );
  }

  if (!hasValidMagicBytes(buffer, normalizedMime)) {
    throw Object.assign(
      new Error("Frame binary magic bytes do not match declared MIME type."),
      { status: 400, code: "INVALID_FRAME_MAGIC_BYTES" },
    );
  }

  return { mime: normalizedMime, buffer };
}

export class FrameSanitizerService {
  /**
   * Decodes, auto-orients, validates post-rotation pixel bounds, strips ALL EXIF/ICC/XMP
   * metadata, and hashes canonical sanitized bytes + raw decoded RGB pixels.
   * All frames are treated as hostile Zone 0 input.
   */
  static async sanitizeFrameBundle(
    rawFrames: unknown,
    options?: { minFrames?: number },
  ): Promise<FrameSanitizationResult> {
    const cal = ModelRegistryService.loadCalibration().pad;
    const minFrames = Math.max(2, options?.minFrames ?? 2);

    if (!Array.isArray(rawFrames) || rawFrames.length < minFrames) {
      throw Object.assign(
        new Error(
          `At least ${minFrames} challenge keyframes are required for server verification.`,
        ),
        { status: 400, code: "INSUFFICIENT_FRAMES" },
      );
    }

    if (rawFrames.length > cal.maxFramesPerSubmission) {
      throw Object.assign(
        new Error(
          `Submission exceeds maximum of ${cal.maxFramesPerSubmission} frames.`,
        ),
        { status: 413, code: "TOO_MANY_FRAMES" },
      );
    }

    const sanitizedFrames: SanitizedFrame[] = [];
    let totalBytes = 0;

    for (let i = 0; i < rawFrames.length; i++) {
      const { buffer } = parseDataUri(rawFrames[i], cal.maxFrameBytes, i);
      totalBytes += buffer.length;
      if (totalBytes > cal.maxTotalPayloadBytes) {
        throw Object.assign(
          new Error(
            `Total frame payload exceeds maximum limit (${cal.maxTotalPayloadBytes} bytes).`,
          ),
          { status: 413, code: "PAYLOAD_TOO_LARGE" },
        );
      }

      let cleanBuffer: Buffer;
      let width = 0;
      let height = 0;
      let stats: Stats;
      let pixelSha256: string;

      try {
        // Apply EXIF rotation + strict decoder safety FIRST so post-rotation dimensions are validated
        const { data: jpegData, info } = await sharp(buffer, {
          failOn: "error",
          limitInputPixels: MAX_INPUT_PIXELS,
        })
          .rotate()
          .jpeg({ quality: 90, mozjpeg: false })
          .toBuffer({ resolveWithObject: true });

        width = info.width || 0;
        height = info.height || 0;

        if (
          width < cal.minFrameWidth ||
          height < cal.minFrameHeight ||
          width > cal.maxFrameWidth ||
          height > cal.maxFrameHeight
        ) {
          throw Object.assign(
            new Error(
              `Frame #${i + 1} post-rotation dimensions (${width}x${height}) are outside allowed bounds (${cal.minFrameWidth}x${cal.minFrameHeight} to ${cal.maxFrameWidth}x${cal.maxFrameHeight}).`,
            ),
            { status: 400, code: "INVALID_FRAME_DIMENSIONS" },
          );
        }

        if (jpegData.length > cal.maxFrameBytes) {
          throw Object.assign(
            new Error(
              `Frame #${i + 1} sanitized output exceeds maximum size limit (${cal.maxFrameBytes} bytes).`,
            ),
            { status: 413, code: "FRAME_TOO_LARGE" },
          );
        }

        cleanBuffer = jpegData;

        // Compute luminance stats AND raw decoded RGB pixel digest for canonical replay defense
        const cleanSharp = sharp(cleanBuffer, {
          failOn: "error",
          limitInputPixels: MAX_INPUT_PIXELS,
        });
        stats = await cleanSharp.clone().grayscale().stats();
        const rawPixels = await cleanSharp.clone().removeAlpha().raw().toBuffer();
        pixelSha256 = crypto.createHash("sha256").update(rawPixels).digest("hex");
      } catch (err: any) {
        if (err?.status) throw err;
        throw Object.assign(
          new Error(`Frame #${i + 1} could not be decoded as a valid image.`),
          { status: 400, code: "CORRUPT_FRAME_IMAGE" },
        );
      }

      const grayChannel = stats.channels[0];
      const meanLuminance = Number((grayChannel?.mean ?? 0).toFixed(2));
      const stdDevLuminance = Number((grayChannel?.stdev ?? 0).toFixed(2));

      // Hash canonical post-sharp cleanBuffer (NOT raw unsanitized input buffer!)
      const canonicalSha256 = crypto
        .createHash("sha256")
        .update(cleanBuffer)
        .digest("hex");

      sanitizedFrames.push({
        index: i,
        mimeType: "image/jpeg",
        width,
        height,
        byteLength: cleanBuffer.length,
        sha256: canonicalSha256,
        pixelSha256,
        sanitizedBuffer: cleanBuffer,
        meanLuminance,
        stdDevLuminance,
      });
    }

    const uniqueCanonicalHashes = new Set(sanitizedFrames.map((f) => f.sha256));
    const uniquePixelHashes = new Set(sanitizedFrames.map((f) => f.pixelSha256));
    const bundleSha256 = crypto
      .createHash("sha256")
      .update(sanitizedFrames.map((f) => f.sha256).join("|"))
      .digest("hex");
    const pixelBundleSha256 = crypto
      .createHash("sha256")
      .update(sanitizedFrames.map((f) => f.pixelSha256).join("|"))
      .digest("hex");

    return {
      frames: sanitizedFrames,
      bundleSha256,
      pixelBundleSha256,
      allFramesIdentical:
        uniqueCanonicalHashes.size === 1 || uniquePixelHashes.size === 1,
      totalBytes,
    };
  }
}
