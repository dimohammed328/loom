/** The WebSocket connection: reconnects by itself and restores its subscriptions. */
import type { ClientMessage, ServerMessage, Topic } from "../../../src/server/protocol.ts";

export type Connection = "connecting" | "open" | "lost";

type Listener = (message: ServerMessage) => void;
type SocketLike = Pick<WebSocket, "send" | "close" | "readyState" | "onopen" | "onclose" | "onmessage">;

const OPEN = 1;
const MAX_DELAY_MS = 5000;

export class Live {
  connection: Connection = "connecting";
  /** True once a connection has been lost, so that a "hello" means updates may have been missed. */
  interrupted = false;
  private socket?: SocketLike;
  private attempts = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly topics = new Map<Topic, number>();
  private readonly listeners = new Set<Listener>();
  private readonly stateListeners = new Set<() => void>();

  constructor(private readonly open: () => SocketLike) {}

  connect(): void {
    const socket = this.open();
    this.socket = socket;
    socket.onopen = () => {
      this.attempts = 0;
      for (const topic of this.topics.keys()) this.send({ type: "subscribe", topic });
      this.setConnection("open");
    };
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as ServerMessage;
      for (const listener of [...this.listeners]) listener(message);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.interrupted = true;
      this.setConnection("lost");
      this.timer = setTimeout(() => this.connect(), Math.min(MAX_DELAY_MS, 250 * 2 ** this.attempts++));
    };
  }

  close(): void {
    clearTimeout(this.timer);
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }

  /** False when there is no connection; nothing is queued. */
  send(message: ClientMessage): boolean {
    if (this.socket?.readyState !== OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  listen(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Subscribe to a topic for as long as at least one caller needs it. */
  topic(topic: Topic): () => void {
    const count = this.topics.get(topic) ?? 0;
    this.topics.set(topic, count + 1);
    if (count === 0) this.send({ type: "subscribe", topic });
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const left = this.topics.get(topic)! - 1;
      if (left > 0) {
        this.topics.set(topic, left);
      } else {
        this.topics.delete(topic);
        this.send({ type: "unsubscribe", topic });
      }
    };
  }

  onConnection = (listener: () => void): (() => void) => {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  };

  private setConnection(connection: Connection): void {
    this.connection = connection;
    for (const listener of [...this.stateListeners]) listener();
  }
}

export const live = new Live(() => new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws`));
