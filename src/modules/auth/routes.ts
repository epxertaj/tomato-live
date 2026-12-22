import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { query } from "../../db/pool.js";
import { signAccessToken, type Role } from "../../common/auth.js";
import { AppError } from "../../common/errors.js";
import { newId } from "../../common/ids.js";

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1)
});

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(128),
  display_name: z.string().min(1).max(100).optional()
});

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/api/auth/login",
    {
      schema: {
        tags: ["auth"],
        summary: "Login with email and password to obtain a short-lived JWT",
        body: {
          type: "object",
          required: ["email", "password"],
          properties: {
            email: { type: "string", format: "email", example: "customer@tomato.local" },
            password: { type: "string", example: "demo-pass-1234" }
          }
        }
      }
    },
    async (request) => {
      const body = loginSchema.parse(request.body);
      const userRes = await query<{
        id: string;
        email: string;
        password_hash: string | null;
        role: Role;
        is_active: boolean;
      }>(
        `SELECT id, email, password_hash, role, is_active
         FROM users
         WHERE LOWER(email) = LOWER($1)`,
        [body.email]
      );

      if (userRes.rows.length === 0) {
        throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password");
      }

      const user = userRes.rows[0];
      if (!user.is_active || !user.password_hash) {
        throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password");
      }

      const valid = await bcrypt.compare(body.password, user.password_hash);
      if (!valid) {
        throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password");
      }

      let riderId: string | undefined;
      let restaurantId: string | undefined;
      if (user.role === "rider") {
        const r = await query<{ id: string }>("SELECT id FROM riders WHERE user_id = $1 LIMIT 1", [user.id]);
        riderId = r.rows[0]?.id;
      } else if (user.role === "restaurant") {
        const r = await query<{ id: string }>("SELECT id FROM restaurants WHERE owner_user_id = $1 LIMIT 1", [user.id]);
        restaurantId = r.rows[0]?.id;
      }

      const token = signAccessToken({
        sub: riderId ?? user.id,
        user_id: user.id,
        role: user.role,
        rider_id: riderId,
        restaurant_id: restaurantId
      });

      return {
        token,
        role: user.role,
        user_id: user.id,
        rider_id: riderId ?? null,
        restaurant_id: restaurantId ?? null
      };
    }
  );

  app.post(
    "/api/auth/register",
    {
      schema: {
        tags: ["auth"],
        summary: "Register a customer account",
        body: {
          type: "object",
          required: ["email", "password"],
          properties: {
            email: { type: "string", format: "email", example: "alice@example.com" },
            password: { type: "string", minLength: 8, example: "secret1234" },
            display_name: { type: "string", example: "Alice" }
          }
        }
      }
    },
    async (request, reply) => {
      const body = registerSchema.parse(request.body);
      const existing = await query("SELECT 1 FROM users WHERE LOWER(email) = LOWER($1)", [body.email]);
      if (existing.rows.length > 0) {
        throw new AppError(409, "EMAIL_EXISTS", "An account with this email already exists");
      }

      const userId = newId();
      const hash = await bcrypt.hash(body.password, 10);
      await query(
        `INSERT INTO users (id, email, password_hash, role, display_name)
         VALUES ($1, $2, $3, 'customer', $4)`,
        [userId, body.email.toLowerCase(), hash, body.display_name ?? null]
      );

      const token = signAccessToken({
        sub: userId,
        user_id: userId,
        role: "customer"
      });

      return reply.code(201).send({
        token,
        role: "customer",
        user_id: userId
      });
    }
  );
}
