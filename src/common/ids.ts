import { randomUUID } from "node:crypto";
import { z } from "zod";

export function newId(): string {
  return randomUUID();
}

export const uuidSchema = z.string().uuid();
