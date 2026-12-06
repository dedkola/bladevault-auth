import { z } from "zod";

// Pieces shared by every cloud sign-in: request checks, the state that carries
// the BladeVault window's origin through the provider, and the popup page that
// hands the result back to that window.

export const base64Url = z.string().regex(/^[A-Za-z0-9_-]+$/);

export const startQuerySchema = z.object({
  client_origin: z.string().url(),
  state: base64Url.min(16).max(256),
  // A SHA-256 PKCE challenge is always 43 base64url characters.
  code_challenge: base64Url.length(43),
});

export const tokenBodySchema = z.object({
  code: z.string().min(1).max(4096),
  code_verifier: base64Url.min(43).max(128),
});

export const refreshBodySchema = z.object({
  refresh_token: z.string().min(1).max(4096),
});

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export function encodeState(clientOrigin: string, state: string): string {
  return btoa(JSON.stringify({ o: clientOrigin, s: state }))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function decodeState(value: string | undefined): { clientOrigin: string; state: string } | null {
  if (!value) return null;
  try {
    const padded = value.replaceAll("-", "+").replaceAll("_", "/");
    const parsed = JSON.parse(atob(padded)) as { o?: unknown; s?: unknown };
    if (typeof parsed.o !== "string" || typeof parsed.s !== "string") return null;
    return { clientOrigin: parsed.o, state: parsed.s };
  } catch {
    return null;
  }
}

function escapeForHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export type PopupResult =
  | { type: string; code: string; state: string }
  | { type: string; error: { message: string } };

// With no trusted origin there is nobody to hand a result to, so the page only
// shows the message.
export function renderPopupPage(
  clientOrigin: string | null,
  payload: PopupResult,
  text: { successTitle: string; failureTitle: string },
) {
  const succeeded = "code" in payload;
  const title = succeeded ? text.successTitle : text.failureTitle;
  const message = succeeded ? "You can close this window and return to BladeVault." : payload.error.message;
  const serializedOrigin = JSON.stringify(clientOrigin).replace(/</g, "\\u003c");
  const serializedPayload = JSON.stringify(payload).replace(/</g, "\\u003c");

  return new Response(
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="referrer" content="no-referrer" />
    <title>${escapeForHtml(title)}</title>
  </head>
  <body style="font-family: Arial, sans-serif; margin: 0; background: #0f1115; color: #f3f4f6;">
    <main style="max-width: 32rem; margin: 4rem auto; padding: 0 1.5rem;">
      <section style="background: #171b22; border: 1px solid #2b3139; border-radius: 1rem; padding: 1.5rem;">
        <h1 style="margin: 0 0 1rem; font-size: 1.25rem;">${escapeForHtml(title)}</h1>
        <p style="margin: 0; line-height: 1.6;">${escapeForHtml(message)}</p>
      </section>
    </main>
    <script>
      const targetOrigin = ${serializedOrigin};
      const payload = ${serializedPayload};
      // Drop the sign-in code from this window's address and history.
      history.replaceState(null, "", location.pathname);
      if (targetOrigin && window.opener && typeof window.opener.postMessage === "function") {
        window.opener.postMessage(payload, targetOrigin);
        window.setTimeout(() => window.close(), 150);
      }
    </script>
  </body>
</html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
}

export async function postTokenForm(url: string, params: Record<string, string>) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  let data: Record<string, unknown> = {};
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    // A missing body is handled through the status code.
  }
  return { ok: response.ok, status: response.status, data };
}

// Providers report a rejected or revoked sign-in as invalid_grant. Everything
// else is treated as a temporary failure so the app keeps its connection.
export function isRejectedGrant(result: { data: Record<string, unknown> }) {
  return result.data.error === "invalid_grant";
}
