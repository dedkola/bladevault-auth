import type { Hono } from "hono";
import type { Env } from "./env";
import { getAuthPublicBaseUrl, isAllowedClientOrigin } from "./env";
import {
  decodeState,
  encodeState,
  isRejectedGrant,
  jsonResponse,
  postTokenForm,
  refreshBodySchema,
  renderPopupPage,
  startQuerySchema,
  tokenBodySchema,
  type PopupResult,
} from "./oauth-popup";

// Google Drive backup sign-in.
//
// BladeVault stores a backup in the user's own Google Drive. This service only
// finishes the Google sign-in and refreshes access, because both steps need the
// Google client secret. It keeps nothing: tokens pass straight back to the
// BladeVault server that asked, and backup data never travels through here.

const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

type DriveEnv = { Bindings: Env };

const POPUP_TEXT = {
  successTitle: "Google Drive connected",
  failureTitle: "Google Drive sign-in failed",
};

function getRedirectUri(env: Pick<Env, "AUTH_PUBLIC_BASE_URL">): string {
  return new URL("/auth/drive/callback", getAuthPublicBaseUrl(env)).toString();
}

function renderDrivePopupPage(clientOrigin: string | null, payload: PopupResult) {
  return renderPopupPage(clientOrigin, payload, POPUP_TEXT);
}

function requestGoogleToken(params: Record<string, string>) {
  return postTokenForm(GOOGLE_TOKEN_URL, params);
}

function googleFailureStatus(result: { data: Record<string, unknown> }) {
  return isRejectedGrant(result) ? 401 : 502;
}

export function registerDriveRoutes<E extends DriveEnv>(app: Hono<E>) {
  app.get("/auth/drive/start", (c) => {
    const parsed = startQuerySchema.safeParse({
      client_origin: c.req.query("client_origin"),
      state: c.req.query("state"),
      code_challenge: c.req.query("code_challenge"),
    });
    if (!parsed.success) return jsonResponse({ error: "Invalid sign-in request" }, 400);
    if (!isAllowedClientOrigin(parsed.data.client_origin, c.env)) {
      return jsonResponse({ error: "client_origin is not allowed" }, 403);
    }
    if (!c.env.GOOGLE_CLIENT_ID || !c.env.GOOGLE_CLIENT_SECRET) {
      return jsonResponse({ error: "Google sign-in is not configured" }, 503);
    }

    const url = new URL(GOOGLE_AUTH_URL);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", c.env.GOOGLE_CLIENT_ID);
    url.searchParams.set("redirect_uri", getRedirectUri(c.env));
    url.searchParams.set("scope", DRIVE_FILE_SCOPE);
    url.searchParams.set("state", encodeState(new URL(parsed.data.client_origin).origin, parsed.data.state));
    // The BladeVault server that started sign-in keeps the verifier, so the
    // code returned to the browser is useless to anyone else.
    url.searchParams.set("code_challenge", parsed.data.code_challenge);
    url.searchParams.set("code_challenge_method", "S256");
    // Offline access with a fresh consent makes Google return a refresh token.
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    return c.redirect(url.toString(), 302);
  });

  app.get("/auth/drive/callback", (c) => {
    const state = decodeState(c.req.query("state"));
    if (!state || !isAllowedClientOrigin(state.clientOrigin, c.env)) {
      return renderDrivePopupPage(null, {
        type: "bladevault-drive-auth-error",
        error: { message: "The sign-in request used an invalid client origin." },
      });
    }

    const code = c.req.query("code");
    if (!code) {
      const denied = c.req.query("error") === "access_denied";
      return renderDrivePopupPage(state.clientOrigin, {
        type: "bladevault-drive-auth-error",
        error: {
          message: denied
            ? "Google Drive access was not granted."
            : "Google sign-in did not complete. Please try again.",
        },
      });
    }

    return renderDrivePopupPage(state.clientOrigin, {
      type: "bladevault-drive-auth-code",
      code,
      state: state.state,
    });
  });

  app.post("/auth/drive/token", async (c) => {
    const parsed = tokenBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return jsonResponse({ error: "invalid_request" }, 400);
    if (!c.env.GOOGLE_CLIENT_ID || !c.env.GOOGLE_CLIENT_SECRET) {
      return jsonResponse({ error: "not_configured" }, 503);
    }

    const result = await requestGoogleToken({
      grant_type: "authorization_code",
      code: parsed.data.code,
      code_verifier: parsed.data.code_verifier,
      redirect_uri: getRedirectUri(c.env),
      client_id: c.env.GOOGLE_CLIENT_ID,
      client_secret: c.env.GOOGLE_CLIENT_SECRET,
    });
    if (!result.ok || typeof result.data.access_token !== "string") {
      return jsonResponse({ error: "sign_in_failed" }, googleFailureStatus(result) === 401 ? 400 : 502);
    }
    return jsonResponse({
      access_token: result.data.access_token,
      refresh_token: result.data.refresh_token ?? null,
      expires_in: result.data.expires_in ?? null,
      scope: result.data.scope ?? "",
    });
  });

  app.post("/auth/drive/refresh", async (c) => {
    const parsed = refreshBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return jsonResponse({ error: "invalid_request" }, 400);
    if (!c.env.GOOGLE_CLIENT_ID || !c.env.GOOGLE_CLIENT_SECRET) {
      return jsonResponse({ error: "not_configured" }, 503);
    }

    const result = await requestGoogleToken({
      grant_type: "refresh_token",
      refresh_token: parsed.data.refresh_token,
      client_id: c.env.GOOGLE_CLIENT_ID,
      client_secret: c.env.GOOGLE_CLIENT_SECRET,
    });
    if (!result.ok || typeof result.data.access_token !== "string") {
      return jsonResponse({ error: "refresh_failed" }, googleFailureStatus(result));
    }
    return jsonResponse({
      access_token: result.data.access_token,
      expires_in: result.data.expires_in ?? null,
    });
  });
}
