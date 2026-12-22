import { env } from "../../config/env.js";
import type { AuthUser } from "../../common/auth.js";
import { assertOrderAccess } from "../orders/service.js";
import { classify_delay, get_order_snapshot } from "./tools.js";

function buildDeterministicAnswer(
  question: string,
  snapshot: Awaited<ReturnType<typeof get_order_snapshot>>,
  delay: Awaited<ReturnType<typeof classify_delay>>
): string {
  const etaText =
    snapshot.eta_seconds === null
      ? "ETA is not available yet (no assigned rider location)."
      : `Estimated arrival is about ${Math.max(1, Math.round(snapshot.eta_seconds / 60))} minute(s) (road-adjusted estimate).`;

  const locationText = snapshot.rider_location
    ? `Latest rider location: (${snapshot.rider_location.lat.toFixed(5)}, ${snapshot.rider_location.lng.toFixed(5)}), last seen at ${snapshot.rider_location.last_seen_at}.`
    : "No rider location is currently available.";

  const lowerQ = question.toLowerCase();
  const isLateQuestion = lowerQ.includes("late") || lowerQ.includes("delay") || lowerQ.includes("slow") || lowerQ.includes("why");

  if (isLateQuestion) {
    return [
      `Order ${snapshot.id} is currently ${snapshot.status} (payment: ${snapshot.payment_status}, last updated ${snapshot.updated_at}).`,
      delay.is_delayed
        ? `Based on order timestamps, the primary delay reason is ${delay.reason} (${delay.elapsed_minutes} min elapsed).`
        : `Based on order timestamps, no threshold delay is currently detected (current phase: ${delay.reason}, ${delay.elapsed_minutes} min elapsed).`,
      etaText,
      locationText
    ].join(" ");
  }

  return [
    `Order ${snapshot.id} is currently ${snapshot.status} (payment: ${snapshot.payment_status}, last updated ${snapshot.updated_at}).`,
    etaText,
    locationText
  ].join(" ");
}

async function generateModelAnswer(
  question: string,
  snapshot: Awaited<ReturnType<typeof get_order_snapshot>>,
  delay: Awaited<ReturnType<typeof classify_delay>>
): Promise<string | null> {
  if (!env.OPENAI_API_KEY) return null;

  const toolFacts = {
    order_id: snapshot.id,
    status: snapshot.status,
    payment_status: snapshot.payment_status,
    updated_at: snapshot.updated_at,
    eta_seconds: snapshot.eta_seconds,
    rider_location: snapshot.rider_location,
    delay_classification: delay
  };

  try {
    const response = await fetch(`${env.OPENAI_BASE_URL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.OPENAI_API_KEY}`
      },
      body: JSON.stringify({
        model: env.OPENAI_MODEL,
        temperature: 0,
        messages: [
          {
            role: "system",
            content:
              "You are Tomato Live support. Answer strictly from the provided tool JSON facts. Never invent statuses, ETAs, locations, or delay causes. Keep it concise (2-4 sentences)."
          },
          {
            role: "user",
            content: `Question: ${question}\n\nTool results:\n${JSON.stringify(toolFacts)}`
          }
        ]
      }),
      signal: AbortSignal.timeout(8000)
    });

    if (!response.ok) return null;
    const json = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content?.trim();
    return content && content.length > 0 ? content : null;
  } catch {
    return null;
  }
}

export async function answerSupportQuestion(params: {
  orderId: string;
  question: string;
  user: AuthUser;
}) {
  // 1. Always authorize BEFORE calling internal tools
  await assertOrderAccess(params.orderId, params.user);

  // 2. Call grounded internal tools
  const [snapshot, delay] = await Promise.all([
    get_order_snapshot(params.orderId),
    classify_delay(params.orderId)
  ]);

  // 3. Pass only tool results to model; deterministic fallback when no API key is set
  const llmAnswer = await generateModelAnswer(params.question, snapshot, delay);
  const answer = llmAnswer ?? buildDeterministicAnswer(params.question, snapshot, delay);

  return {
    order_id: snapshot.id,
    answer,
    mode: llmAnswer ? "llm" : "deterministic_fallback",
    delay_reason: delay.reason,
    is_delayed: delay.is_delayed,
    evidence: delay.evidence,
    facts: {
      status: snapshot.status,
      payment_status: snapshot.payment_status,
      last_updated: snapshot.updated_at,
      eta_seconds: snapshot.eta_seconds,
      rider_location: snapshot.rider_location
    }
  };
}
