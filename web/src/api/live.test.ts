import { expect, test } from "bun:test";
import { Live } from "./live.ts";

class FakeSocket {
  readyState = 0;
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {}
  up() {
    this.readyState = 1;
    this.onopen?.();
  }
  down() {
    this.readyState = 3;
    this.onclose?.();
  }
}

test("topics are counted and restored after a reconnect", async () => {
  const sockets: FakeSocket[] = [];
  const live = new Live(() => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket as never;
  });
  const states: string[] = [];
  live.onConnection(() => states.push(live.connection));
  const release = live.topic("runs");
  live.connect();
  expect(live.send({ type: "groom-interrupt", sessionId: "x" })).toBe(false);
  sockets[0]!.up();
  const releaseAgain = live.topic("runs");
  expect(sockets[0]!.sent).toEqual([{ type: "subscribe", topic: "runs" }]);

  release();
  release();
  sockets[0]!.down();
  await Bun.sleep(270);
  sockets[1]!.up();
  expect(sockets[1]!.sent).toEqual([{ type: "subscribe", topic: "runs" }]);
  releaseAgain();
  expect(sockets[1]!.sent.at(-1)).toEqual({ type: "unsubscribe", topic: "runs" });
  expect(states).toEqual(["open", "lost", "open"]);

  const got: unknown[] = [];
  live.listen((message) => got.push(message));
  sockets[1]!.onmessage?.({ data: '{"type":"hello"}' });
  expect(got).toEqual([{ type: "hello" }]);
  live.close();
});
