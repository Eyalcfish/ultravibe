// One-off probe: full OAuth flow + tools/list through the public tunnel URL.
const base = process.argv[2] ?? "http://127.0.0.1:3000";
const password = (await import("node:fs")).readFileSync(".env.local", "utf8").match(/^MCP_AUTH_PASSWORD=(.*)$/m)[1].trim();
const { createHash, randomBytes } = await import("node:crypto");
const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const state = randomBytes(16).toString("base64url");
const resource = `${base}/mcp`;
const reg = await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "probe-client", redirect_uris: ["http://127.0.0.1:1/callback"], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }) });
const client = await reg.json();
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
// Previously-approved redirect targets skip the consent form entirely: the
// authorize page is already a redirect page carrying the code.
const autoResult = /location\.replace\("([^"]+)"\)/.exec(page)?.[1];
let result;
let code;
if (autoResult) {
  console.log("authorize: auto-consented (no password prompt)");
  result = autoResult;
} else {
  const requestId = /name="request_id" value="([^"]+)"/.exec(page)[1];
  const consent = await fetch(`${base}/oauth/consent`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ request_id: requestId, password, decision: "approve" }), redirect: "manual" });
  const consentBody = await consent.text();
  result = consent.headers.get("location") ?? /location\.replace\("([^"]+)"\)/.exec(consentBody)?.[1];
}
code = new URL(result).searchParams.get("code");
const tokenRes = await fetch(`${base}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: "http://127.0.0.1:1/callback", code_verifier: verifier, resource }) });
const tokens = await tokenRes.json();
const list = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tokens.access_token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) });
const text = await list.text();
const match = /data: (.*)/.exec(text);
const tools = match ? JSON.parse(match[1]).result.tools.map((t) => t.name) : text.slice(0, 200);
console.log(`tools/list via ${base}:`, list.status, JSON.stringify(tools));
