import "dotenv/config";
import { formatWebhookSignatureHeader } from "../src/modules/payments/webhook.js";

const orderId = process.argv[2] ?? "REPLACE_WITH_ORDER_ID";
const amount = Number(process.argv[3] ?? 39900);
const eventId = process.argv[4] ?? `evt_${Date.now()}`;
const secret = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const url = process.env.API_URL ?? "http://localhost:3000";

const body = JSON.stringify({
  id: eventId,
  type: "payment.succeeded",
  data: { order_id: orderId, amount }
});
const ts = Math.floor(Date.now() / 1000);
const signature = formatWebhookSignatureHeader(secret, ts, body);

console.log(`curl -i -X POST "${url}/api/payments/webhook" \\`);
console.log(`  -H "Content-Type: application/json" \\`);
console.log(`  -H "X-Signature: ${signature}" \\`);
console.log(`  --data '${body}'`);
