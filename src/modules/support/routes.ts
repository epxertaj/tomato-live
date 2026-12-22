import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getAuthUser, requireAuth } from "../../common/auth.js";
import { answerSupportQuestion } from "./service.js";

const askBodySchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(1).max(500)
});

export async function supportRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/api/support/ask",
    {
      preHandler: [requireAuth()],
      schema: {
        tags: ["support"],
        summary: "Grounded order support using internal snapshot and delay tools",
        security: [{ bearerAuth: [] }],
        body: {
          type: "object",
          required: ["order_id", "question"],
          properties: {
            order_id: { type: "string", format: "uuid" },
            question: { type: "string", example: "Where is my order and why is it late?" }
          }
        }
      }
    },
    async (request) => {
      const body = askBodySchema.parse(request.body);
      const user = getAuthUser(request);
      return answerSupportQuestion({
        orderId: body.order_id,
        question: body.question,
        user
      });
    }
  );
}
