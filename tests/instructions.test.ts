import { describe, expect, it } from "vitest";
import { InstructionHub } from "../src/coordination/instructions.js";

describe("instruction hub", () => {
  it("wakes a parked waiter when an instruction is sent", async () => {
    const hub = new InstructionHub();
    const waiting = hub.waitFor("worker-a", 30);
    const delivery = hub.send("worker-a", "inspect the phone photos", "coordinator");
    expect(delivery.delivered).toBe("waiting");
    const outcome = await waiting;
    expect(outcome).toMatchObject({ status: "received", from: "coordinator", instruction: "inspect the phone photos" });
  });

  it("queues instructions sent while nobody is waiting", async () => {
    const hub = new InstructionHub();
    const delivery = hub.send("worker-b", "run the pipeline", "coordinator");
    expect(delivery).toEqual({ delivered: "queued", queued: 1 });
    const outcome = await hub.waitFor("worker-b", 5);
    expect(outcome).toMatchObject({ status: "received", instruction: "run the pipeline" });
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
    const agents = hub.list().map((agent) => ({ id: agent.id, waiting: agent.waiting, pending: agent.pendingInstructions }));
    expect(agents).toEqual(expect.arrayContaining([
      { id: "worker-d", waiting: true, pending: 0 },
      { id: "worker-e", waiting: false, pending: 1 },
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
