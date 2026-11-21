// End-to-end test of the inter-agent instructions through the public endpoint:
// client W parks in wait_for_instructions, client C discovers it with read_IDs
// and wakes it with send_instruction.
const base = process.argv[2] ?? "http://127.0.0.1:3000";
const password = (await import("node:fs")).readFileSync(".env.local", "utf8").match(/^MCP_AUTH_PASSWORD=(.*)$/m)[1].trim();
const { createHash, randomBytes } = await import("node:crypto");

async function connectClient(name) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const resource = `${base}/mcp`;
  const reg = await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: ["http://127.0.0.1:1/callback"], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }) });
  const client = await reg.json();
  const authorizeUrl = new URL(`${base}/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", client.client_id);
  authorizeUrl.searchParams.set("redirect_uri", "http://127.0.0.1:1/callback");
  authorizeUrl.searchParams.set("scope", "mcp:tools");
  authorizeUrl.searchParams.set("state", randomBytes(16).toString("base64url"));
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", resource);
  const page = await (await fetch(authorizeUrl, { redirect: "manual" })).text();
  const autoResult = /location\.replace\("([^"]+)"\)/.exec(page)?.[1];
  let result;
  if (autoResult) result = autoResult;
  else {
    const requestId = /name="request_id" value="([^"]+)"/.exec(page)[1];
    const consent = await fetch(`${base}/oauth/consent`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ request_id: requestId, password, decision: "approve" }), redirect: "manual" });
    const body = await consent.text();
    result = consent.headers.get("location") ?? /location\.replace\("([^"]+)"\)/.exec(body)?.[1];
  }
  const code = new URL(result).searchParams.get("code");
  const tokenRes = await fetch(`${base}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: "http://127.0.0.1:1/callback", code_verifier: verifier, resource }) });
  const tokens = await tokenRes.json();
  const call = async (body) => {
    const response = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tokens.access_token}` }, body: JSON.stringify(body) });
    const text = await response.text();
    const match = /data: (.*)/.exec(text);
    return match ? JSON.parse(match[1]) : JSON.parse(text);
  };
  const callAll = async (body) => {
    const response = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tokens.access_token}` }, body: JSON.stringify(body) });
    const text = await response.text();
    const messages = [...text.matchAll(/data: (.*)/g)].map((match) => JSON.parse(match[1]));
    return messages.length > 0 ? messages : [JSON.parse(text)];
  };
  await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name, version: "1.0" } } });
  return { call, callAll };
}

const worker = await connectClient("selftest-worker");
const coordinator = await connectClient("selftest-coordinator");

const waitPromise = worker.callAll({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wait_for_instructions", arguments: { id: "selftest-worker", timeout_seconds: 30 }, _meta: { progressToken: "selftest-progress-1" } } });
await new Promise((resolve) => setTimeout(resolve, 1500));

const listing = await coordinator.call({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_IDs", arguments: {} } });
console.log("read_IDs:", listing.result.content[0].text);

const sent = await coordinator.call({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "send_instruction", arguments: { id: "selftest-worker", instruction: "inspect the phone photos", from: "selftest-coordinator" } } });
console.log("send_instruction:", sent.result.content[0].text);

const events = await waitPromise;
const progress = events.filter((event) => event.method === "notifications/progress");
const final = events.find((event) => event.id === 2);
console.log("progress notifications:", progress.length, progress.map((event) => event.params?.message));
console.log("wait_for_instructions:", final.result.content[0].text);

// The subagent should now be 'thinking'; then it re-waits and the coordinator
// kills it, which frees the id.
const afterWork = await coordinator.call({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "read_IDs", arguments: {} } });
console.log("read_IDs after work:", afterWork.result.content[0].text);

const waitAgain = worker.callAll({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "wait_for_instructions", arguments: { id: "selftest-worker", timeout_seconds: 30 } } });
await new Promise((resolve) => setTimeout(resolve, 1500));
const killed = await coordinator.call({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "send_instruction", arguments: { id: "selftest-worker", kill: true, from: "selftest-coordinator" } } });
console.log("send_instruction kill:", killed.result.content[0].text);
const killedEvents = await waitAgain;
const killedFinal = killedEvents.find((event) => event.id === 6);
console.log("wait after kill:", killedFinal.result.content[0].text);
const afterKill = await coordinator.call({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "read_IDs", arguments: {} } });
console.log("read_IDs after kill:", afterKill.result.content[0].text);

