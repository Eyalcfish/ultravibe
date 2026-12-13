import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { instructionHub } from "../src/coordination/instructions.js";
import { createUtilityServer } from "../src/utility/server.js";

async function connect(): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createUtilityServer().connect(serverTransport);
  const client = new Client({ name: "activity-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

const text = (result: any): string => result.content[0].text;

describe("read_activity", () => {
  it("tags each tool call with the agent that made it", async () => {
    const client = await connect();
    const after = JSON.parse(text(await client.callTool({ name: "read_activity", arguments: { after: Number.MAX_SAFE_INTEGER } }))).last;

    await client.callTool({ name: "run_command", arguments: { command: "echo tagged", agent_id: "worker-1" } });
    await client.callTool({ name: "run_command", arguments: { command: "echo nobody-working" } });
    // Exactly one agent working on an instruction: untagged calls are its.
    const parked = instructionHub.waitFor("solo-worker", 5);
    instructionHub.send("solo-worker", "do it", "boss");
    await parked;
    await client.callTool({ name: "run_command", arguments: { command: "echo untagged" } });
    instructionHub.send("solo-worker", "", "boss", { kill: true });

    const { events } = JSON.parse(text(await client.callTool({ name: "read_activity", arguments: { after } })));
    const started = events.filter((event: any) => event.status === "started").map((event: any) => [event.input.command, event.agent]);
    expect(started).toEqual([["echo tagged", "worker-1"], ["echo nobody-working", undefined], ["echo untagged", "solo-worker"]]);
    expect(events.find((event: any) => event.status === "completed").output).toContain("tagged");
    expect(events[0].input).not.toHaveProperty("agent_id");
  });
});
