import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError } from "../../common/errors.js";

export interface ParsedSignature {
  timestamp: number;
  v1: string;
}

export function computeWebhookSignature(secret: string, timestamp: number, rawBody: string | Buffer): string {
  const payload = Buffer.isBuffer(rawBody)
    ? Buffer.concat([Buffer.from(`${timestamp}.`, "utf8"), rawBody])
    : Buffer.from(`${timestamp}.${rawBody}`, "utf8");
  return createHmac("sha256", secret).update(payload).digest("hex");
}

export function formatWebhookSignatureHeader(secret: string, timestamp: number, rawBody: string | Buffer): string {
  const sig = computeWebhookSignature(secret, timestamp, rawBody);
  return `t=${timestamp},v1=${sig}`;
}

export function parseSignatureHeader(headerValue: string | undefined): ParsedSignature {
  if (!headerValue || typeof headerValue !== "string") {
    throw new AppError(401, "INVALID_SIGNATURE", "Missing X-Signature header");
  }

  let timestampStr: string | null = null;
  let v1: string | null = null;

  for (const part of headerValue.split(",")) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (key === "t") timestampStr = value;
    if (key === "v1") v1 = value;
  }

  if (!timestampStr || !/^\d+$/.test(timestampStr)) {
    throw new AppError(401, "INVALID_SIGNATURE", "Invalid or missing signature timestamp");
  }

  if (!v1 || !/^[0-9a-fA-F]{64}$/.test(v1)) {
    throw new AppError(401, "INVALID_SIGNATURE", "Invalid or missing v1 hex HMAC-SHA256 signature");
  }

  return {
    timestamp: Number.parseInt(timestampStr, 10),
    v1: v1.toLowerCase()
  };
}

export function verifyWebhookSignature(params: {
  header: string | undefined;
  rawBody: Buffer;
  secret: string;
  toleranceSec: number;
  nowSec?: number;
}): void {
  const { timestamp, v1 } = parseSignatureHeader(params.header);
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);

  if (Math.abs(nowSec - timestamp) > params.toleranceSec) {
    throw new AppError(
      401,
      "SIGNATURE_EXPIRED",
      `Webhook timestamp outside allowed tolerance of ${params.toleranceSec} seconds`
    );
  }

  const expectedHex = computeWebhookSignature(params.secret, timestamp, params.rawBody);
  const actualBuf = Buffer.from(v1, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");

  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new AppError(401, "INVALID_SIGNATURE", "Webhook signature verification failed");
  }
}
