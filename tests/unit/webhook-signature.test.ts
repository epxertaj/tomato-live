import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatWebhookSignatureHeader,
  verifyWebhookSignature
} from "../../src/modules/payments/webhook.js";
import { AppError } from "../../src/common/errors.js";

describe("Payment webhook HMAC-SHA256 verification", () => {
  const secret = "whsec_aiopen_r2_test";
  const rawBody = Buffer.from('{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"00000000-0000-4000-8000-000000000001","amount":1234}}');

  it("accepts a valid signature within tolerance", () => {
    const now = 1_700_000_000;
    const header = formatWebhookSignatureHeader(secret, now, rawBody);
    assert.doesNotThrow(() =>
      verifyWebhookSignature({ header, rawBody, secret, toleranceSec: 300, nowSec: now + 60 })
    );
  });

  it("rejects tampered raw bytes", () => {
    const now = 1_700_000_000;
    const header = formatWebhookSignatureHeader(secret, now, rawBody);
    const tampered = Buffer.from(rawBody.toString("utf8").replace("1234", "9999"));
    assert.throws(
      () => verifyWebhookSignature({ header, rawBody: tampered, secret, toleranceSec: 300, nowSec: now }),
      (err: unknown) => err instanceof AppError && err.code === "INVALID_SIGNATURE"
    );
  });

  it("rejects expired timestamps outside tolerance", () => {
    const now = 1_700_000_000;
    const header = formatWebhookSignatureHeader(secret, now - 301, rawBody);
    assert.throws(
      () => verifyWebhookSignature({ header, rawBody, secret, toleranceSec: 300, nowSec: now }),
      (err: unknown) => err instanceof AppError && err.code === "SIGNATURE_EXPIRED"
    );
  });

  it("rejects invalid hex signatures", () => {
    const now = 1_700_000_000;
    assert.throws(
      () => verifyWebhookSignature({ header: `t=${now},v1=not-hex`, rawBody, secret, toleranceSec: 300, nowSec: now }),
      (err: unknown) => err instanceof AppError && err.code === "INVALID_SIGNATURE"
    );
  });
});
