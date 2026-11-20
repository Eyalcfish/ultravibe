// Simulates a full MCP OAuth client flow against the local UltraVibe server:
// register -> authorize (PKCE) -> consent -> token exchange.
const base = "http://127.0.0.1:3000";
const password = (await import("node:fs")).readFileSync(".env.local", "utf8").match(/^MCP_AUTH_PASSWORD=(.*)$/m)[1].trim();
const { createHash, randomBytes } = await import("node:crypto");

const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const state = randomBytes(16).toString("base64url");

const metadata = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
const resource = `${metadata.issuer.replace(/\/$/, "")}/mcp`;

const reg = await fetch(`${base}/register`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    client_name: "probe-client",
    redirect_uris: ["http://127.0.0.1:1/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  }),
});
const client = await reg.json();
console.log("register:", reg.status, client.client_id);

const authorizeUrl = new URL(`${base}/authorize`);
authorizeUrl.searchParams.set("response_type", "code");
authorizeUrl.searchParams.set("client_id", client.client_id);
authorizeUrl.searchParams.set("redirect_uri", "http://127.0.0.1:1/callback");
authorizeUrl.searchParams.set("scope", "mcp:tools");
authorizeUrl.searchParams.set("state", state);
authorizeUrl.searchParams.set("code_challenge", challenge);
authorizeUrl.searchParams.set("code_challenge_method", "S256");
authorizeUrl.searchParams.set("resource", resource);
const page = await (await fetch(authorizeUrl, { redirect: "manual" })).text();
const requestId = /name="request_id" value="([^"]+)"/.exec(page)?.[1];
console.log("authorize page ok:", Boolean(requestId));

const consent = await fetch(`${base}/oauth/consent`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ request_id: requestId, password, decision: "approve" }),
  redirect: "manual",
});
const consentBody = await consent.text();
// The consent endpoint answers 200 with a JS/meta-refresh redirect page
// (a 303 made some OAuth popups freeze), so read the target out of the HTML.
const result = consent.headers.get("location") ?? /location\.replace\("([^"]+)"\)/.exec(consentBody)?.[1];
if (!result) throw new Error(`consent returned no redirect target (status ${consent.status}): ${consentBody.slice(0, 300)}`);
const callback = new URL(result);
const code = callback.searchParams.get("code");
console.log("consent:", consent.status, "code:", Boolean(code), "iss:", callback.searchParams.get("iss"));

const tokenRes = await fetch(`${base}/token`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: client.client_id,
    redirect_uri: "http://127.0.0.1:1/callback",
    code_verifier: verifier,
    resource,
  }),
});
const tokenText = await tokenRes.text();
let tokens = {};
try { tokens = JSON.parse(tokenText); } catch { /* keep empty */ }
console.log("token:", tokenRes.status, "access_token:", Boolean(tokens.access_token), "refresh_token:", Boolean(tokens.refresh_token));
if (!tokens.access_token) console.log("token body:", tokenText);

const mcpRes = await fetch(`${base}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tokens.access_token}` },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "probe", version: "1.0" } } }),
});
console.log("mcp initialize with bearer:", mcpRes.status);
