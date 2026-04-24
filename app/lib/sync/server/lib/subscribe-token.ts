const encoder = new TextEncoder();

function toBase64Url(bytes: ArrayBuffer): string {
  const bin = String.fromCharCode(...new Uint8Array(bytes));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(s: string): string {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  return atob(padded + "=".repeat(padLen));
}

async function hmacSha256Base64Url(
  secret: string,
  message: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return toBase64Url(sig);
}

export async function createSubscribeToken(
  clientId: string,
  sessionId: string,
  secret: string,
  ttlSeconds: number,
): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const body = JSON.stringify({ cid: clientId, sid: sessionId, exp });
  const sig = await hmacSha256Base64Url(secret, body);
  const u8 = encoder.encode(body);
  const payload = toBase64Url(
    u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength),
  );
  return `${payload}.${sig}`;
}

export async function verifySubscribeToken(
  token: string,
  secret: string,
): Promise<{ clientId: string; sessionId: string } | null> {
  const dot = token.indexOf(".");
  if (dot === -1) {
    return null;
  }

  const payloadB64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let body: string;
  try {
    body = fromBase64Url(payloadB64);
  } catch {
    return null;
  }

  const expectedSig = await hmacSha256Base64Url(secret, body);
  if (expectedSig !== sig) {
    return null;
  }

  let parsed: { cid?: string; sid?: string; exp?: number };
  try {
    parsed = JSON.parse(body) as { cid?: string; sid?: string; exp?: number };
  } catch {
    return null;
  }

  if (!parsed.cid || !parsed.sid || typeof parsed.exp !== "number") {
    return null;
  }

  if (parsed.exp < Math.floor(Date.now() / 1000)) {
    return null;
  }

  return { clientId: parsed.cid, sessionId: parsed.sid };
}
