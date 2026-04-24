/**
 * Reads end-user auth from the incoming browser → connector request.
 * Forward this to app callbacks as the `Authorization` header (do not log full values).
 */
export type ForwardedEndUserAuth = {
  /** Full header value, e.g. `Bearer <jwt>` */
  authorization?: string;
};

export function readForwardedEndUserAuth(
  request: Request,
): ForwardedEndUserAuth {
  const raw = request.headers.get("authorization");
  if (!raw?.trim()) {
    return {};
  }

  return { authorization: raw.trim() };
}
