import { describe, expect, it } from "vitest";
import { InstructionHub } from "../src/coordination/instructions.js";

describe("instruction hub", () => {
  it("wakes a parked waiter when an instruction is sent", async () => {
    const hub = new InstructionHub();
    const waiting = hub.waitFor("worker-a", 30);
    const delivery = hub.send("worker-a", "inspect the phone photos", "coordinator");
    expect(delivery.delivered).toBe("waiting");
    const outcome = await waiting;
    expect(outcome).toMatchObject({ status: "received", from: "coordinator", next_action: "wait_for_instructions" });
    expect(outcome.status === "received" ? outcome.instruction : "").toContain("inspect the phone photos");
  });

  it("tells the subagent to re-wait on the same id after the task", async () => {
    const hub = new InstructionHub();
    const waiting = hub.waitFor("worker-loop", 30);
    hub.send("worker-loop", "do one thing", "coordinator");
    const outcome = await waiting;
    expect(outcome.status).toBe("received");
    if (outcome.status !== "received") return;
    expect(outcome.instruction).toContain('call wait_for_instructions again with id "worker-loop"');
    expect(outcome.instruction).toContain('Pass agent_id: "worker-loop" to every tool that takes it');
  });

  it("routes a worker's reply back to the sender without another reply request", async () => {
    const hub = new InstructionHub();
    const worker = hub.waitFor("worker-r", 30);
    hub.send("worker-r", "report the branch", "t3-boss");
    const task = await worker;
    if (task.status !== "received") throw new Error(task.status);
    expect(task.instruction).toContain('send_instruction(id: "t3-boss", instruction: <your result>, reply: true, from: "worker-r")');

    const boss = hub.waitFor("t3-boss", 30);
    hub.send("t3-boss", "main", "worker-r", { reply: true });
    expect(await boss).toEqual({ status: "received", from: "worker-r", instruction: "main", sentAt: expect.any(String), reply: true });
    // A reply is a result, not work: the receiver does not show as thinking, parked or queued.
    expect(hub.list().find((agent) => agent.id === "t3-boss")?.state).toBe("idle");
    hub.send("t3-boss", "late", "worker-r", { reply: true });
    await hub.waitFor("t3-boss", 30);
    expect(hub.list().find((agent) => agent.id === "t3-boss")?.state).toBe("idle");
  });

  it("resends an instruction the agent lost until its result comes back", async () => {
    const hub = new InstructionHub();
    const boss = hub.waitFor("boss", 30);
    const first = hub.waitFor("worker-lost", 30);
    hub.send("worker-lost", "count the files", "boss");
    expect(await first).toMatchObject({ status: "received", from: "boss" });

    // The chat stopped before it saw the instruction and came back with a new wait.
    const again = await hub.waitFor("worker-lost", 30);
    expect(again).toMatchObject({ status: "received", from: "boss" });
    expect(again.status === "received" ? again.instruction : "").toMatch(/^\[UltraVibe\] Resent:[\s\S]*count the files/);

    hub.send("boss", "42", "worker-lost", { reply: true });
    expect(await boss).toMatchObject({ status: "received", instruction: "42", reply: true });
    expect(await hub.waitFor("worker-lost", 1)).toMatchObject({ status: "timeout" });
  });

  it("resends even if the sender has not started waiting yet", async () => {
    const hub = new InstructionHub();
    const first = hub.waitFor("worker-early", 30);
    hub.send("worker-early", "do it", "t3-early");
    await first;
    expect(await hub.waitFor("worker-early", 30)).toMatchObject({ status: "received", from: "t3-early" });
  });

  it("hands out newer queued work before resending", async () => {
    const hub = new InstructionHub();
    void hub.waitFor("boss-b", 30);
    const first = hub.waitFor("worker-busy", 30);
    hub.send("worker-busy", "task A", "boss-b");
    await first;
    hub.send("worker-busy", "task B", "boss-b");
    const next = await hub.waitFor("worker-busy", 30);
    expect(next.status === "received" ? next.instruction : "").toMatch(/^task B/);
  });

  it("keeps a lost instruction from one sender while serving another", async () => {
    const hub = new InstructionHub();
    void hub.waitFor("boss-a", 30);
    const first = hub.waitFor("worker-two", 30);
    hub.send("worker-two", "task A", "boss-a");
    await first; // lost by the chat
    hub.send("worker-two", "task B", "boss-c");
    const b = await hub.waitFor("worker-two", 30);
    expect(b.status === "received" ? b.instruction : "").toMatch(/^task B/);
    hub.send("boss-c", "B done", "worker-two", { reply: true });
    const again = await hub.waitFor("worker-two", 30);
    expect(again).toMatchObject({ status: "received", from: "boss-a" });
    expect(again.status === "received" ? again.instruction : "").toMatch(/Resent:[\s\S]*task A/);
  });

  it("keeps the instruction owed when the reply cannot be delivered", async () => {
    const hub = new InstructionHub();
    const first = hub.waitFor("worker-full", 30);
    hub.send("worker-full", "do it", "boss-full");
    await first;
    for (let i = 0; i < 50; i++) hub.send("boss-full", `note ${i}`, "someone");
    expect(() => hub.send("boss-full", "result", "worker-full", { reply: true })).toThrow(/queued/);
    expect(await hub.waitFor("worker-full", 30)).toMatchObject({ status: "received", from: "boss-full" });
  });

  it("does not resend once the sender has gone", async () => {
    const hub = new InstructionHub();
    void hub.waitFor("t3-turn", 30);
    const first = hub.waitFor("worker-gone", 30);
    hub.send("worker-gone", "do it", "t3-turn");
    await first;
    hub.send("t3-turn", "", "worker-gone", { kill: true });
    expect(await hub.waitFor("worker-gone", 1)).toMatchObject({ status: "timeout" });
  });

  it("asks anonymous senders for no reply", async () => {
    const hub = new InstructionHub();
    const worker = hub.waitFor("worker-anon", 30);
    hub.send("worker-anon", "do it", "anonymous");
    const task = await worker;
    expect(task.status === "received" ? task.instruction : "").not.toContain("send your result back");
  });

  it("marks the agent as thinking while it works and waiting again afterwards", async () => {
    const hub = new InstructionHub();
    const first = hub.waitFor("worker-t", 30);
    hub.send("worker-t", "work", "coordinator");
    await first;
    expect(hub.list().find((agent) => agent.id === "worker-t")?.state).toBe("thinking");
    hub.send("coordinator", "result", "worker-t", { reply: true });

    const second = hub.waitFor("worker-t", 30);
    expect(hub.list().find((agent) => agent.id === "worker-t")?.state).toBe("waiting");
    hub.send("worker-t", "done", "coordinator");
    await second;
  });

  it("queues instructions sent while nobody is waiting", async () => {
    const hub = new InstructionHub();
    const delivery = hub.send("worker-b", "run the pipeline", "coordinator");
    expect(delivery).toEqual({ delivered: "queued", queued: 1 });
    const outcome = await hub.waitFor("worker-b", 5);
    expect(outcome.status === "received" ? outcome.instruction : "").toContain("run the pipeline");
    // Instruction picked up from the queue: the agent is working on it.
    expect(hub.list().find((agent) => agent.id === "worker-b")?.state).toBe("thinking");
  });

  it("kills a parked agent, drops queued work and frees the id", async () => {
    const hub = new InstructionHub();
    hub.send("worker-k", "queued task", "coordinator");
    const waiting = hub.waitFor("worker-k", 30);
    // The queued task was consumed by the wait; answer it and park again for the kill.
    await waiting;
    hub.send("coordinator", "result", "worker-k", { reply: true });
    const parked = hub.waitFor("worker-k", 30);
    const result = hub.send("worker-k", "", "coordinator", { kill: true });
    expect(result).toEqual({ delivered: "killed", queued: 0 });
    expect(await parked).toMatchObject({ status: "killed" });
    expect(hub.list().map((agent) => agent.id)).not.toContain("worker-k");
  });

  it("frees an idle id even when nobody is parked", () => {
    const hub = new InstructionHub();
    hub.send("worker-idle", "queued task", "coordinator");
    expect(hub.list().map((agent) => agent.id)).toContain("worker-idle");
    expect(hub.send("worker-idle", "", "coordinator", { kill: true })).toEqual({ delivered: "killed", queued: 0 });
    expect(hub.list().map((agent) => agent.id)).not.toContain("worker-idle");
  });

  it("times out when nothing arrives", async () => {
    const hub = new InstructionHub();
    const outcome = await hub.waitFor("worker-c", 1);
    expect(outcome).toEqual({ status: "timeout", seconds: 1 });
  });

  it("lists parked and idle agents", async () => {
    const hub = new InstructionHub();
    const waiting = hub.waitFor("worker-d", 30);
    hub.send("worker-e", "queued task", "coordinator");
    const agents = hub.list().map((agent) => ({ id: agent.id, state: agent.state, pending: agent.pendingInstructions }));
    expect(agents).toEqual(expect.arrayContaining([
      { id: "worker-d", state: "waiting", pending: 0 },
      { id: "worker-e", state: "idle", pending: 1 },
    ]));
    hub.send("worker-d", "done", "coordinator");
    await waiting;
  });

  it("reports progress immediately and while parked", async () => {
    const hub = new InstructionHub();
    const ticks: number[] = [];
    const waiting = hub.waitFor("worker-g", 30, undefined, (elapsed) => ticks.push(elapsed));
    // The first tick is emitted synchronously when the wait starts.
    expect(ticks).toEqual([0]);
    hub.send("worker-g", "go", "coordinator");
    await waiting;
  });

  it("aborts when the client disconnects", async () => {
    const hub = new InstructionHub();
    const controller = new AbortController();
    const waiting = hub.waitFor("worker-f", 30, controller.signal);
    controller.abort();
    expect(await waiting).toEqual({ status: "aborted" });
    const agent = hub.list().find((entry) => entry.id === "worker-f");
    expect(agent?.waiting).toBe(false);
  });
});
