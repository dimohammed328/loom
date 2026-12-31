/** Topic-based fan-out to connected browsers. */
import type { ServerWebSocket } from "bun";
import { LoomError } from "../core/types.ts";
import type { ClientMessage, ServerMessage, Topic } from "./protocol.ts";

export interface SocketData {
  topics: Set<string>;
}

type Socket = ServerWebSocket<SocketData>;

const TOPIC = /^(runs|run:.+|groom:.+)$/;

export class Hub {
  private readonly sockets = new Set<Socket>();
  /** Handles everything except (un)subscribe. */
  onMessage: (message: ClientMessage) => void | Promise<void> = () => {};
  /** Messages a new subscriber needs to catch up. */
  onSubscribe: (topic: Topic) => ServerMessage[] = () => [];

  broadcast(message: ServerMessage): void {
    const text = JSON.stringify(message);
    for (const socket of this.sockets) socket.send(text);
  }

  /** Deliver once to every socket subscribed to any of the topics. */
  publish(topics: Topic[], message: ServerMessage): void {
    let text: string | undefined;
    for (const socket of this.sockets) {
      if (!topics.some((topic) => socket.data.topics.has(topic))) continue;
      text ??= JSON.stringify(message);
      socket.send(text);
    }
  }

  readonly handlers = {
    open: (socket: Socket) => {
      this.sockets.add(socket);
      send(socket, { type: "hello" });
    },
    close: (socket: Socket) => {
      this.sockets.delete(socket);
    },
    message: async (socket: Socket, raw: string | Buffer) => {
      try {
        const message = parse(raw);
        if (message.type === "subscribe") {
          if (!TOPIC.test(String(message.topic))) throw new LoomError("invalid", "unknown topic");
          // No await between adding the topic and the catch-up, so nothing is missed or repeated.
          socket.data.topics.add(message.topic);
          for (const catchUp of this.onSubscribe(message.topic)) send(socket, catchUp);
        } else if (message.type === "unsubscribe") {
          socket.data.topics.delete(message.topic);
        } else {
          await this.onMessage(message);
        }
      } catch (error) {
        const code = error instanceof LoomError ? error.code : "internal";
        send(socket, { type: "error", code, message: (error as Error).message });
      }
    },
  };
}

function send(socket: Socket, message: ServerMessage): void {
  socket.send(JSON.stringify(message));
}

function parse(raw: string | Buffer): ClientMessage {
  let value: unknown;
  try {
    value = JSON.parse(raw.toString());
  } catch {
    throw new LoomError("invalid", "message is not valid JSON");
  }
  if (typeof value !== "object" || value === null || typeof (value as { type?: unknown }).type !== "string") {
    throw new LoomError("invalid", "message has no type");
  }
  return value as ClientMessage;
}
