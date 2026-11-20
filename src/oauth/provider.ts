import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import type { Response } from "express";
import { errorDetails, logEvent } from "../logging/logger.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

const ACCESS_TOKEN_SECONDS = 15 * 60;
const REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60;
// The browser consent page may stay open while a provider completes its linking flow.
// Keep that pending request longer than the short-lived authorization code issued after approval.
const AUTHORIZATION_REQUEST_SECONDS = 15 * 60;
const AUTHORIZATION_CODE_SECONDS = 5 * 60;
const COMPLETED_AUTHORIZATION_SECONDS = 2 * 60;
const ALLOWED_SCOPES = new Set(["mcp:tools"]);

type PendingAuthorization = Omit<AuthorizationParams, "scopes"> & { scopes: string[]; clientId: string; createdAt: number };
type AuthorizationCode = PendingAuthorization & { expiresAt: number };
type CompletedAuthorization = { redirectUrl: string; expiresAt: number };
type StoredToken = { clientId: string; scopes: string[]; resource?: URL; expiresAt: number };
type StoredTokenFile = { clientId: string; scopes: string[]; resource?: string; expiresAt: number };
type PersistedOAuthStore = {
  clients: Record<string, OAuthClientInformationFull>;
  accessTokens: Record<string, StoredTokenFile>;
  refreshTokens: Record<string, StoredTokenFile>;
  approvedRedirectUris: string[];
};

// Registered clients and issued tokens survive restarts so connected MCP
// clients (e.g. Gemini) keep working without re-authorizing after an update
// or a relaunch of the launcher. The path is relative to the server's cwd
// (the UltraVibe project directory).
const OAUTH_STORE_PATH = path.join(process.cwd(), ".bridge", "oauth-store.json");

export class McpOAuthProvider implements OAuthServerProvider {
  readonly clientsStore = {
    getClient: async (clientId: string) => this.clients.get(clientId),
    registerClient: async (client: OAuthClientInformationFull) => {
      this.clients.set(client.client_id, client);
      this.savePersistedStore();
      return client;
    },
  };

  private readonly clients = new Map<string, OAuthClientInformationFull>();
  private readonly pendingAuthorizations = new Map<string, PendingAuthorization>();
  private readonly completedAuthorizations = new Map<string, CompletedAuthorization>();
  private readonly authorizationCodes = new Map<string, AuthorizationCode>();
  private readonly accessTokens = new Map<string, StoredToken>();
  private readonly refreshTokens = new Map<string, StoredToken>();
  // Redirect URIs approved once with the owner password re-authorize silently,
  // so a client (e.g. Gemini) can insert its own authorization on a fresh
  // token flow without the owner clicking through the consent page again.
  private readonly approvedRedirectUris = new Set<string>();

  constructor(
    private readonly issuerUrl: URL,
    private readonly resourceUrl: URL,
    private readonly ownerPassword: string,
  ) {
    this.loadPersistedStore();
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const requestedScopes = params.scopes ?? [];
    const scopes = requestedScopes.length > 0 ? requestedScopes : ["mcp:tools"];
    if (scopes.some((scope) => !ALLOWED_SCOPES.has(scope))) {
      res.status(400).type("text/plain").send("This MCP server does not support one or more requested scopes.");
      return;
    }

    const requestId = randomBytes(32).toString("base64url");
    this.pendingAuthorizations.set(requestId, { ...params, resource: params.resource ?? this.resourceUrl, clientId: client.client_id, scopes, createdAt: Date.now() });
    this.expirePendingAuthorizations();
    if (this.approvedRedirectUris.has(params.redirectUri)) {
      // Remembered approval: complete the authorization silently so the MCP
      // client can re-authorize itself without the owner re-entering the
      // password. Same redirect page shape as the consent result (a 303 made
      // some OAuth popups freeze).
      const redirect = new URL(params.redirectUri);
      redirect.searchParams.set("iss", this.issuerUrl.href);
      if (params.state) redirect.searchParams.set("state", params.state);
      const code = randomBytes(32).toString("base64url");
      this.authorizationCodes.set(code, {
        ...this.pendingAuthorizations.get(requestId)!,
        expiresAt: Math.floor(Date.now() / 1000) + AUTHORIZATION_CODE_SECONDS,
      });
      this.pendingAuthorizations.delete(requestId);
      redirect.searchParams.set("code", code);
      logEvent("INFO", "oauth.auto_consent", { clientId: client.client_id });
      this.sendRedirectPage(res, redirect.href);
      return;
    }
    const name = escapeHtml(client.client_name || "MCP client");
    const scriptNonce = randomBytes(16).toString("base64");
    const form = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize UltraVibe</title><style>body{font:16px system-ui;max-width:34rem;margin:4rem auto;padding:0 1.25rem;color:#182230}label{display:block;margin:1.2rem 0 .4rem}input{box-sizing:border-box;width:100%;padding:.7rem;font:inherit}button{margin:.8rem .5rem 0 0;padding:.65rem 1rem;font:inherit;cursor:pointer}.allow{background:#155eef;color:white;border:0;border-radius:.35rem}</style><h1>Authorize ${name}</h1><p>This client is requesting access to your UltraVibe MCP tools.</p><form id="consent-form" method="post" action="/oauth/consent"><input type="hidden" name="request_id" value="${requestId}"><input id="decision" type="hidden" name="decision" value="approve"><label for="password">Owner password</label><input id="password" name="password" type="password" autocomplete="current-password" required><button class="allow" type="submit" value="approve">Authorize</button><button type="submit" value="deny">Cancel</button><p id="submit-status" aria-live="polite"></p></form><script nonce="${scriptNonce}">document.getElementById('consent-form').addEventListener('submit',function(event){document.getElementById('decision').value=event.submitter&&event.submitter.value==='deny'?'deny':'approve';document.querySelectorAll('button').forEach(function(button){button.disabled=true});document.getElementById('submit-status').textContent='Sending your approval to the MCP client…'});</script></html>`;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${scriptNonce}'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`);
    res.status(200).type("html").send(form);
  }

  completeAuthorization(requestId: string, password: string, approve: boolean): string | "invalid_password" | undefined {
    const pending = this.pendingAuthorizations.get(requestId);
    if (!pending) {
      const completed = this.completedAuthorizations.get(requestId);
      if (completed && completed.expiresAt > Date.now()) return completed.redirectUrl;
      this.completedAuthorizations.delete(requestId);
      return undefined;
    }
    if (Date.now() - pending.createdAt > AUTHORIZATION_REQUEST_SECONDS * 1000) {
      this.pendingAuthorizations.delete(requestId);
      return undefined;
    }
    if (approve && !this.passwordMatches(password)) return "invalid_password";
    this.pendingAuthorizations.delete(requestId);

    const redirect = new URL(pending.redirectUri);
    redirect.searchParams.set("iss", this.issuerUrl.href);
    if (!approve) {
      redirect.searchParams.set("error", "access_denied");
      if (pending.state) redirect.searchParams.set("state", pending.state);
      return this.rememberCompletion(requestId, redirect.href);
    }
    const code = randomBytes(32).toString("base64url");
    this.authorizationCodes.set(code, { ...pending, expiresAt: Math.floor(Date.now() / 1000) + AUTHORIZATION_CODE_SECONDS });
    if (approve) {
      // Remember this redirect target so future authorizations from the same
      // client skip the consent page entirely.
      this.approvedRedirectUris.add(pending.redirectUri);
      this.savePersistedStore();
    }
    redirect.searchParams.set("code", code);
    if (pending.state) redirect.searchParams.set("state", pending.state);
    return this.rememberCompletion(requestId, redirect.href);
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const code = this.authorizationCodes.get(authorizationCode);
    if (!code || code.clientId !== client.client_id || code.expiresAt <= Math.floor(Date.now() / 1000)) {
      logEvent("ERROR", "oauth.pkce_challenge_failed", { codeFound: Boolean(code), clientIdMatch: code?.clientId === client.client_id });
      throw new Error("Invalid or expired authorization code");
    }
    return code.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    try {
      const code = this.authorizationCodes.get(authorizationCode);
      if (!code || code.clientId !== client.client_id || code.expiresAt <= Math.floor(Date.now() / 1000)) {
        throw new Error(`Invalid or expired authorization code (found=${Boolean(code)}, clientMatch=${code?.clientId === client.client_id})`);
      }
      if (redirectUri !== code.redirectUri || !sameResource(code.resource, resource, this.resourceUrl)) {
        throw new Error(`Authorization code does not match this client, redirect URI, or resource (redirectMatch=${redirectUri === code.redirectUri}, grantedResource=${code.resource?.href ?? "none"}, requestedResource=${resource?.href ?? "none"}, expectedResource=${this.resourceUrl.href})`);
      }
      this.authorizationCodes.delete(authorizationCode);
      return this.issueTokens(client.client_id, code.scopes, code.resource);
    } catch (error) {
      logEvent("ERROR", "oauth.token_exchange_failed", errorDetails(error));
      throw error;
    }
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const token = this.refreshTokens.get(refreshToken);
    if (!token || token.clientId !== client.client_id || token.expiresAt <= Math.floor(Date.now() / 1000)) {
      throw new Error("Invalid or expired refresh token");
    }
    const grantedScopes = scopes ?? token.scopes;
    if (grantedScopes.some((scope) => !token.scopes.includes(scope)) || !sameResource(token.resource, resource, this.resourceUrl)) {
      throw new Error("Refresh token scope or resource mismatch");
    }
    this.refreshTokens.delete(refreshToken);
    return this.issueTokens(client.client_id, grantedScopes, token.resource);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const stored = this.accessTokens.get(token);
    if (!stored || stored.expiresAt <= Math.floor(Date.now() / 1000)) {
      this.accessTokens.delete(token);
      throw new Error("Invalid or expired access token");
    }
    return {
      token,
      clientId: stored.clientId,
      scopes: stored.scopes,
      expiresAt: stored.expiresAt,
      resource: stored.resource,
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const access = this.accessTokens.get(request.token);
    if (access?.clientId === client.client_id) this.accessTokens.delete(request.token);
    const refresh = this.refreshTokens.get(request.token);
    if (refresh?.clientId === client.client_id) this.refreshTokens.delete(request.token);
    this.savePersistedStore();
  }

  private loadPersistedStore(): void {
    try {
      if (!existsSync(OAUTH_STORE_PATH)) return;
      const raw = JSON.parse(readFileSync(OAUTH_STORE_PATH, "utf8")) as Partial<PersistedOAuthStore>;
      const revive = (entry: StoredTokenFile): StoredToken | null => {
        try {
          if (typeof entry?.clientId !== "string" || !Array.isArray(entry?.scopes) || typeof entry?.expiresAt !== "number") return null;
          return { clientId: entry.clientId, scopes: entry.scopes, resource: entry.resource ? new URL(entry.resource) : undefined, expiresAt: entry.expiresAt };
        } catch {
          return null;
        }
      };
      const now = Math.floor(Date.now() / 1000);
      for (const [clientId, client] of Object.entries(raw.clients ?? {})) {
        if (client && typeof client.client_id === "string") this.clients.set(clientId, client);
      }
      for (const [token, entry] of Object.entries(raw.accessTokens ?? {})) {
        const revived = revive(entry);
        if (revived && revived.expiresAt > now) this.accessTokens.set(token, revived);
      }
      for (const [token, entry] of Object.entries(raw.refreshTokens ?? {})) {
        const revived = revive(entry);
        if (revived && revived.expiresAt > now) this.refreshTokens.set(token, revived);
      }
      for (const redirectUri of raw.approvedRedirectUris ?? []) {
        if (typeof redirectUri === "string" && redirectUri.startsWith("https://")) this.approvedRedirectUris.add(redirectUri);
      }
      logEvent("INFO", "oauth.store_loaded", { clients: this.clients.size, accessTokens: this.accessTokens.size, refreshTokens: this.refreshTokens.size, approvedRedirectUris: this.approvedRedirectUris.size });
    } catch (error) {
      logEvent("ERROR", "oauth.store_load_failed", errorDetails(error));
    }
  }

  private savePersistedStore(): void {
    const serialize = (token: StoredToken): StoredTokenFile => ({ clientId: token.clientId, scopes: token.scopes, resource: token.resource?.href, expiresAt: token.expiresAt });
    const payload: PersistedOAuthStore = {
      clients: Object.fromEntries(this.clients),
      accessTokens: Object.fromEntries([...this.accessTokens].map(([token, stored]) => [token, serialize(stored)])),
      refreshTokens: Object.fromEntries([...this.refreshTokens].map(([token, stored]) => [token, serialize(stored)])),
      approvedRedirectUris: [...this.approvedRedirectUris],
    };
    try {
      mkdirSync(path.dirname(OAUTH_STORE_PATH), { recursive: true });
      const temporaryPath = `${OAUTH_STORE_PATH}.tmp`;
      writeFileSync(temporaryPath, JSON.stringify(payload), "utf8");
      renameSync(temporaryPath, OAUTH_STORE_PATH);
    } catch (error) {
      logEvent("ERROR", "oauth.store_save_failed", errorDetails(error));
    }
  }

  private issueTokens(clientId: string, scopes: string[], resource?: URL): OAuthTokens {
    const now = Math.floor(Date.now() / 1000);
    const accessToken = randomBytes(32).toString("base64url");
    const refreshToken = randomBytes(48).toString("base64url");
    this.accessTokens.set(accessToken, { clientId, scopes, resource, expiresAt: now + ACCESS_TOKEN_SECONDS });
    this.refreshTokens.set(refreshToken, { clientId, scopes, resource, expiresAt: now + REFRESH_TOKEN_SECONDS });
    this.savePersistedStore();
    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: ACCESS_TOKEN_SECONDS,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }

  private passwordMatches(password: string): boolean {
    const actual = createHash("sha256").update(password).digest();
    const expected = createHash("sha256").update(this.ownerPassword).digest();
    return timingSafeEqual(actual, expected);
  }

  // Navigates the (popup) browser to the redirect target via JavaScript with a
  // meta-refresh fallback - a plain 303 made some OAuth popups freeze.
  private sendRedirectPage(res: Response, redirectUrl: string): void {
    const nonce = randomBytes(16).toString("base64");
    const safeCallback = redirectUrl.replace(/"/g, "&quot;").replace(/</g, "&lt;");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'`);
    res.status(200).type("html").send(
      `<!doctype html><html><meta charset="utf-8"><title>Authorization complete</title>`
      + `<meta http-equiv="refresh" content="0; url=${safeCallback}">`
      + `<script nonce="${nonce}">location.replace(${JSON.stringify(redirectUrl)});</script>`
      + `<p>Authorization complete. Returning to the client…</p></html>`,
    );
  }

  private expirePendingAuthorizations(): void {
    const now = Date.now();
    const cutoff = now - AUTHORIZATION_REQUEST_SECONDS * 1000;
    for (const [key, value] of this.pendingAuthorizations) if (value.createdAt < cutoff) this.pendingAuthorizations.delete(key);
    for (const [key, value] of this.completedAuthorizations) if (value.expiresAt <= now) this.completedAuthorizations.delete(key);
  }

  private rememberCompletion(requestId: string, redirectUrl: string): string {
    this.completedAuthorizations.set(requestId, { redirectUrl, expiresAt: Date.now() + COMPLETED_AUTHORIZATION_SECONDS * 1000 });
    return redirectUrl;
  }
}

function sameResource(granted: URL | undefined, requested: URL | undefined, expected: URL): boolean {
  // Some clients send an origin-only or path-suffixed resource; accept either
  // as long as the origin matches the protected resource this server serves.
  const acceptable = (candidate: URL | undefined): boolean =>
    !candidate || candidate.href === expected.href || (candidate.origin === expected.origin && (candidate.pathname === "/" || candidate.pathname === expected.pathname));
  if (!acceptable(requested)) return false;
  // Bind the granted resource to the exchanged one when both are present.
  return !granted || !requested || granted.href === requested.href;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}
