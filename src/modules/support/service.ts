import { env } from "../../config/env.js";
import type { AuthUser } from "../../common/auth.js";
import { assertOrderAccess } from "../orders/service.js";
import { classify_delay, get_order_snapshot } from "./tools.js";

function buildDeterministicAnswer(
  question: string,
  snapshot: Awaited<ReturnType<typeof get_order_snapshot>>,
  delay: Awaited<ReturnType<typeof classify_delay>>
): string {
  if (snapshot.status === "DELIVERED" || snapshot.status === "CANCELLED") {
    const when = snapshot.status === "DELIVERED" ? snapshot.delivered_at : snapshot.cancelled_at;
    return `Order ${snapshot.id} is ${snapshot.status} (at ${new Date(when as string).toISOString()}). No further delivery is expected.`;
  }

  const etaText =
    snapshot.eta_seconds === null
      ? "ETA is not available yet."
      : `Estimated arrival is about ${Math.max(1, Math.round(snapshot.eta_seconds / 60))} minute(s).`;

  const locationText = snapshot.rider_location
    ? `Latest rider location: (${snapshot.rider_location.lat.toFixed(5)}, ${snapshot.rider_location.lng.toFixed(5)}).`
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

const STATUSES = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"];

/** Rejects a model answer that names an order status other than the real one. */
export function isGroundedAnswer(answer: string, status: string): boolean {
  const text = answer.toUpperCase().replace(/PICKED[ -]UP/g, "PICKED_UP");
  return STATUSES.every((s) => s === status || !new RegExp(`\\b${s}\\b`).test(text));
}

interface ModelMessage {
  role: string;
  content: string | null;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

// The order id is bound server-side, so the model cannot ask about another order.
const TOOLS = [
  ["get_order_snapshot", "Current status, ETA and rider location of the customer's order"],
  ["classify_delay", "Delay reason for the customer's order, with evidence"]
].map(([name, description]) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties: {} } }
}));

type SupportFocus = "location" | "delay" | "both";

function parseSupportFocus(content: string): SupportFocus | null {
  const cleaned = content.trim().replace(/^\x60\x60\x60(?:json)?\s*/i, "").replace(/\s*\x60\x60\x60$/, "").trim();
  const word = cleaned.toLowerCase();
  if (word === "location" || word === "delay" || word === "both") return word;
  try {
    const parsed = JSON.parse(cleaned) as { focus?: unknown } | null;
    return parsed?.focus === "location" || parsed?.focus === "delay" || parsed?.focus === "both"
      ? parsed.focus
      : null;
  } catch {
    return null;
  }
}

async function generateModelFocus(question: string, orderId: string): Promise<SupportFocus | null> {
  const gemini = Boolean(env.GEMINI_API_KEY);
  const apiKey = gemini ? env.GEMINI_API_KEY : env.OPENAI_API_KEY;
  const baseUrl = gemini
    ? "https://generativelanguage.googleapis.com/v1beta/openai"
    : env.OPENAI_BASE_URL.replace(/\/$/, "");
  const model = gemini ? env.GEMINI_MODEL : env.OPENAI_MODEL;
  const usedTools = new Set<string>();
  const reportFallback = (reason: string, status?: number) => {
    console.warn("Support model fallback", { provider: gemini ? "gemini" : "openai", reason, status });
  };
  if (!apiKey) {
    reportFallback("not_configured");
    return null;
  }

  const messages: ModelMessage[] = [
    {
      role: "system",
      content:
        'You are Tomato Live support. Call both get_order_snapshot and classify_delay. Then return only JSON with a focus field: {"focus":"location"}, {"focus":"delay"}, or {"focus":"both"}. Choose the focus that answers the customer question.'
    },
    { role: "user", content: question }
  ];

  try {
    for (let turn = 0; turn < 4; turn++) {
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          ...(!gemini && { temperature: 0 }),
          messages,
          tools: TOOLS,
          tool_choice: !gemini && turn === 0 ? "required" : "auto"
        }),
        signal: AbortSignal.timeout(gemini ? 12000 : 8000)
      });
      if (!response.ok) {
        reportFallback("http_error", response.status);
        return null;
      }

      const json = (await response.json()) as { choices?: Array<{ message?: ModelMessage }> };
      const message = json.choices?.[0]?.message;
      if (!message) {
        reportFallback("empty_response");
        return null;
      }

      if (!message.tool_calls?.length) {
        if (!usedTools.has("get_order_snapshot") || !usedTools.has("classify_delay")) {
          messages.push(message, { role: "user", content: "Call both order tools before answering." });
          continue;
        }
        const content = message.content?.trim();
        if (!content) return null;
        const focus = parseSupportFocus(content);
        if (!focus) reportFallback("invalid_focus");
        return focus;
      }

      messages.push(message);
      for (const call of message.tool_calls) {
        if (call.function.name === "get_order_snapshot" || call.function.name === "classify_delay") {
          usedTools.add(call.function.name);
        }
        const result =
          call.function.name === "get_order_snapshot"
            ? await get_order_snapshot(orderId)
            : call.function.name === "classify_delay"
              ? await classify_delay(orderId)
              : { error: "unknown tool" };
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    reportFallback("tool_calls_incomplete");
    return null;
  } catch {
    reportFallback("request_failed");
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

  // 3. Let the model select the focus after tool calls. Render facts from the
  // snapshot and delay results so model prose cannot invent an ETA or cause.
  const modelFocus = await generateModelFocus(params.question, snapshot.id);
  const answerQuestion = modelFocus === "delay" || modelFocus === "both"
    ? `${params.question} why is it late`
    : params.question;
  const answer = buildDeterministicAnswer(answerQuestion, snapshot, delay);

  return {
    order_id: snapshot.id,
    answer,
    mode: modelFocus ? "llm" : "deterministic_fallback",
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
