import jwt, { type SignOptions } from "jsonwebtoken";
import type { FastifyRequest, FastifyReply } from "fastify";
import { env } from "../config/env.js";
import { AppError } from "./errors.js";

export type Role = "customer" | "restaurant" | "rider" | "admin";

export interface AuthUser {
  sub: string; // actor ID (user ID for customer/admin/restaurant owner, or rider ID for rider tokens)
  user_id: string; // backing users.id
  role: Role;
  rider_id?: string;
  restaurant_id?: string;
}

declare module "fastify" {
  interface FastifyRequest {
    authUser?: AuthUser;
  }
}

export function signAccessToken(payload: AuthUser, expiresIn: string = env.JWT_EXPIRES_IN): string {
  const options: SignOptions = {
    issuer: env.JWT_ISSUER,
    expiresIn: expiresIn as SignOptions["expiresIn"]
  };
  return jwt.sign(payload, env.JWT_SECRET, options);
}

export function verifyAccessToken(token: string): AuthUser {
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, {
      issuer: env.JWT_ISSUER
    }) as jwt.JwtPayload;

    if (!decoded || typeof decoded.sub !== "string" || typeof decoded.role !== "string") {
      throw new AppError(401, "UNAUTHORIZED", "Invalid authentication token payload");
    }

    const role = decoded.role as Role;
    if (!["customer", "restaurant", "rider", "admin"].includes(role)) {
      throw new AppError(401, "UNAUTHORIZED", "Invalid token role");
    }

    return {
      sub: decoded.sub,
      user_id: typeof decoded.user_id === "string" ? decoded.user_id : decoded.sub,
      role,
      rider_id: typeof decoded.rider_id === "string" ? decoded.rider_id : undefined,
      restaurant_id: typeof decoded.restaurant_id === "string" ? decoded.restaurant_id : undefined
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(401, "UNAUTHORIZED", "Invalid or expired authentication token");
  }
}

function extractBearerToken(request: FastifyRequest, allowQueryToken: boolean): string | null {
  const authHeader = request.headers.authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token.length > 0) return token;
  }

  if (allowQueryToken && request.query && typeof request.query === "object") {
    const q = request.query as Record<string, unknown>;
    if (typeof q.token === "string" && q.token.trim().length > 0) {
      return q.token.trim();
    }
  }
  return null;
}

export function requireAuth(opts: { allowQueryToken?: boolean } = {}) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const token = extractBearerToken(request, opts.allowQueryToken ?? false);
    if (!token) {
      throw new AppError(401, "UNAUTHORIZED", "Missing bearer authentication token");
    }
    request.authUser = verifyAccessToken(token);
  };
}

export function requireRoles(...allowed: Role[]) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    if (!request.authUser) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }
    if (!allowed.includes(request.authUser.role)) {
      throw new AppError(403, "FORBIDDEN", `Role '${request.authUser.role}' is not permitted for this action`);
    }
  };
}

export function getAuthUser(request: FastifyRequest): AuthUser {
  if (!request.authUser) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }
  return request.authUser;
}
