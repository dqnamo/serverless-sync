import { errorResponse, json } from "../lib/http";
import type { DurableObjectStateLike } from "../lib/runtime";

export class QuerySubscriptionDurableObject {
  private readonly state: DurableObjectStateLike;

  constructor(state: DurableObjectStateLike) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/subscribe") {
      return this.handleSubscribe();
    }

    if (request.method === "POST" && url.pathname === "/broadcast") {
      return this.handleBroadcast(request);
    }

    return errorResponse(404, "not found");
  }

  private handleSubscribe(): Response {
    const pair = newWebSocketPair();
    const client = pair[0];
    const server = pair[1];

    if (this.state.acceptWebSocket) {
      this.state.acceptWebSocket(server);
    } else {
      (server as WebSocket & { accept?: () => void }).accept?.();
    }

    return new Response(null, {
      status: 101,
      ...({ webSocket: client } as ResponseInit),
    });
  }

  private async handleBroadcast(request: Request): Promise<Response> {
    const payload = (await request.json()) as { current_cursor?: number };
    const sockets = this.state.getWebSockets?.() ?? [];

    for (const socket of sockets) {
      socket.send(
        JSON.stringify({
          type: "cursor",
          current_cursor: payload.current_cursor,
        }),
      );
    }

    return json({
      ok: true,
      delivered: sockets.length,
    });
  }
}

function newWebSocketPair(): { 0: WebSocket; 1: WebSocket } {
  return new (
    globalThis as typeof globalThis & {
      WebSocketPair: new () => { 0: WebSocket; 1: WebSocket };
    }
  ).WebSocketPair();
}
