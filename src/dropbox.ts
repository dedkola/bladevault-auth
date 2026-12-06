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

// Dropbox backup sign-in.
//
// Works like the Google Drive sign-in, so connecting Dropbox in BladeVault is
// one click: the app key and the redirect address live here, not on every
// BladeVault server. Dropbox signs in public clients with PKCE, so no app
// secret is needed. Nothing is stored and backup data never travels through
// here.

const DROPBOX_AUTH_URL = "https://www.dropbox.com/oauth2/authorize";
const DROPBOX_TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
// Read and write files in the app's own folder; nothing else in Dropbox.
const DROPBOX_SCOPES = ["files.metadata.read", "files.content.read", "files.content.write"];

const AUTH_CODE_MESSAGE = "bladevault-dropbox-auth-code";
const AUTH_ERROR_MESSAGE = "bladevault-dropbox-auth-error";

const POPUP_TEXT = {
  successTitle: "Dropbox connected",
  failureTitle: "Dropbox sign-in failed",
};

type DropboxEnv = { Bindings: Env };

function getRedirectUri(env: Pick<Env, "AUTH_PUBLIC_BASE_URL">): string {
  return new URL("/auth/dropbox/callback", getAuthPublicBaseUrl(env)).toString();
}

function getAppKey(env: Pick<Env, "DROPBOX_APP_KEY">): string | null {
  return env.DROPBOX_APP_KEY?.trim() || null;
}

function renderDropboxPopupPage(clientOrigin: string | null, payload: PopupResult) {
  return renderPopupPage(clientOrigin, payload, POPUP_TEXT);
}

function requestDropboxToken(params: Record<string, string>) {
  return postTokenForm(DROPBOX_TOKEN_URL, params);
}

export function registerDropboxRoutes<E extends DropboxEnv>(app: Hono<E>) {
  app.get("/auth/dropbox/start", (c) => {
    const parsed = startQuerySchema.safeParse({
      client_origin: c.req.query("client_origin"),
      state: c.req.query("state"),
      code_challenge: c.req.query("code_challenge"),
    });
    if (!parsed.success) return jsonResponse({ error: "Invalid sign-in request" }, 400);
    if (!isAllowedClientOrigin(parsed.data.client_origin, c.env)) {
      return jsonResponse({ error: "client_origin is not allowed" }, 403);
    }
    const appKey = getAppKey(c.env);
    if (!appKey) return jsonResponse({ error: "Dropbox sign-in is not configured" }, 503);

    const url = new URL(DROPBOX_AUTH_URL);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", appKey);
    url.searchParams.set("redirect_uri", getRedirectUri(c.env));
    url.searchParams.set("scope", DROPBOX_SCOPES.join(" "));
    url.searchParams.set("state", encodeState(new URL(parsed.data.client_origin).origin, parsed.data.state));
    // The BladeVault server that started sign-in keeps the verifier, so the
    // code returned to the browser is useless to anyone else.
    url.searchParams.set("code_challenge", parsed.data.code_challenge);
    url.searchParams.set("code_challenge_method", "S256");
    // Offline access makes Dropbox return a refresh token.
    url.searchParams.set("token_access_type", "offline");
    // Always show the approval page, like Google's prompt=consent, so a page
    // that opens this link cannot get a code without the user seeing it.
    url.searchParams.set("force_reapprove", "true");
    return c.redirect(url.toString(), 302);
  });

  app.get("/auth/dropbox/callback", (c) => {
    const state = decodeState(c.req.query("state"));
    if (!state || !isAllowedClientOrigin(state.clientOrigin, c.env)) {
      return renderDropboxPopupPage(null, {
        type: AUTH_ERROR_MESSAGE,
        error: { message: "The sign-in request used an invalid client origin." },
      });
    }

    const code = c.req.query("code");
    if (!code) {
      const denied = c.req.query("error") === "access_denied";
      return renderDropboxPopupPage(state.clientOrigin, {
        type: AUTH_ERROR_MESSAGE,
        error: {
          message: denied
            ? "Dropbox access was not granted."
            : "Dropbox sign-in did not complete. Please try again.",
        },
      });
    }

    return renderDropboxPopupPage(state.clientOrigin, {
      type: AUTH_CODE_MESSAGE,
      code,
      state: state.state,
    });
  });

  app.post("/auth/dropbox/token", async (c) => {
    const parsed = tokenBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return jsonResponse({ error: "invalid_request" }, 400);
    const appKey = getAppKey(c.env);
    if (!appKey) return jsonResponse({ error: "not_configured" }, 503);

    const result = await requestDropboxToken({
      grant_type: "authorization_code",
      code: parsed.data.code,
      code_verifier: parsed.data.code_verifier,
      redirect_uri: getRedirectUri(c.env),
      client_id: appKey,
    });
    if (!result.ok || typeof result.data.access_token !== "string") {
      return jsonResponse({ error: "sign_in_failed" }, isRejectedGrant(result) ? 400 : 502);
    }
    // Only what BladeVault needs; the Dropbox account id stays out.
    return jsonResponse({
      access_token: result.data.access_token,
      refresh_token: result.data.refresh_token ?? null,
      expires_in: result.data.expires_in ?? null,
      scope: result.data.scope ?? "",
    });
  });

  app.post("/auth/dropbox/refresh", async (c) => {
    const parsed = refreshBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return jsonResponse({ error: "invalid_request" }, 400);
    const appKey = getAppKey(c.env);
    if (!appKey) return jsonResponse({ error: "not_configured" }, 503);

    // A refresh token issued through PKCE refreshes with the app key alone.
    const result = await requestDropboxToken({
      grant_type: "refresh_token",
      refresh_token: parsed.data.refresh_token,
      client_id: appKey,
    });
    if (!result.ok || typeof result.data.access_token !== "string") {
      return jsonResponse({ error: "refresh_failed" }, isRejectedGrant(result) ? 401 : 502);
    }
    return jsonResponse({
      access_token: result.data.access_token,
      expires_in: result.data.expires_in ?? null,
    });
  });
}
