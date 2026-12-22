import { EventEmitter } from "node:events";
import type { Redis } from "ioredis";
import { createRedisClient } from "../../redis/client.js";

export interface TrackingEventMessage {
  event_id: string;
  order_id: string;
  event_type: string;
  timestamp: string;
  data: Record<string, unknown>;
}

const CHANNEL_PREFIX = "tomato:track:";

export function orderChannel(orderId: string): string {
  return `${CHANNEL_PREFIX}${orderId}`;
}

export class TrackingBus {
  private readonly emitter = new EventEmitter();
  private pubClient: Redis | null = null;
  private subClient: Redis | null = null;
  private initialized = false;

  constructor() {
    this.emitter.setMaxListeners(500);
  }

  private ensureClients(): void {
    if (this.initialized) return;
    this.initialized = true;
    this.pubClient = createRedisClient("sse-pub");
    this.subClient = createRedisClient("sse-sub");

    this.subClient.on("message", (channel: string, raw: string) => {
      try {
        const parsed = JSON.parse(raw) as TrackingEventMessage;
        this.emitter.emit(channel, parsed);
      } catch {
        // Ignore malformed messages
      }
    });
  }

  async publish(message: TrackingEventMessage): Promise<void> {
    this.ensureClients();
    const channel = orderChannel(message.order_id);
    const serialized = JSON.stringify(message);
    try {
      await this.pubClient?.publish(channel, serialized);
    } catch {
      // Fallback to in-process emitter if Redis publish fails momentarily
      this.emitter.emit(channel, message);
    }
  }

  async subscribe(orderId: string, handler: (msg: TrackingEventMessage) => void): Promise<() => Promise<void>> {
    this.ensureClients();
    const channel = orderChannel(orderId);
    const isFirst = this.emitter.listenerCount(channel) === 0;
    this.emitter.on(channel, handler);

    if (isFirst && this.subClient) {
      try {
        await this.subClient.subscribe(channel);
      } catch {
        // Keep local listener active; snapshot on reconnect recovers state
      }
    }

    return async () => {
      this.emitter.off(channel, handler);
      if (this.emitter.listenerCount(channel) === 0 && this.subClient) {
        try {
          await this.subClient.unsubscribe(channel);
        } catch {
          // ignore
        }
      }
    };
  }

  async close(): Promise<void> {
    this.pubClient?.disconnect();
    this.subClient?.disconnect();
    this.pubClient = null;
    this.subClient = null;
    this.initialized = false;
  }
}

export const trackingBus = new TrackingBus();
