import type { JsonValue } from "./runtime";

export function json<T extends JsonValue | Record<string, unknown>>(
  data: T,
  init?: ResponseInit,
): Response {
  return new Response(JSON.stringify(data, null, 2), {
    headers: {
      "content-type": "application/json; charset=utf-8",
    },
    ...init,
  });
}

export function errorResponse(status: number, message: string): Response {
  return json(
    {
      ok: false,
      error: message,
    },
    { status },
  );
}
