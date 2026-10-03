import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadAllowedCommands, runCommand } from "../src/commands/runner.js";
import { BridgeError } from "../src/types/public-api.js";
import { temporaryDirectory } from "./temp.js";

describe("allowlisted command runner", () => {
  it("runs a literal pipeline without invoking a shell", async () => {
    const directory = temporaryDirectory("command-runner-");
    writeFileSync(join(directory, "file-one.txt"), "one");
    writeFileSync(join(directory, "other.txt"), "two");

    const result = await runCommand({ command: `ls ${directory} | grep "file"`, cwd: directory });

    expect(result.ok).toBe(true);
    expect(result.stdout.trim()).toBe("file-one.txt");
  });

  it("keeps cd state inside one command invocation", async () => {
    const directory = temporaryDirectory("command-runner-");
    const result = await runCommand({ command: "cd .. && pwd", cwd: directory });

    expect(result.ok).toBe(true);
    expect(result.stdout.trim()).toBe(result.cwd);
  });

  it("enforces the output limit without retaining excess output", async () => {
    await expect(runCommand({ command: "printf 12345", cwd: process.cwd(), maxOutputChars: 4 }))
      .rejects.toMatchObject({ code: "command_output_limit" });
  });

  it("applies output limits to the final pipeline output", async () => {
    const directory = temporaryDirectory("command-pipeline-");
    const input = join(directory, "many-lines.txt");
    writeFileSync(input, `${Array.from({ length: 200_000 }, (_, index) => `line-${String(index).padStart(6, "0")}`).join("\n")}\n`);

    const result = await runCommand({ command: `cat ${input} | tail -5`, cwd: directory, maxOutputChars: 1_000 });

    expect(result.ok).toBe(true);
    expect(result.stdout.trim().split("\n")).toHaveLength(5);
  });

  it("allows safe sed transforms and rejects mutating inspection forms", async () => {
    const directory = temporaryDirectory("command-policy-");
    const path = join(directory, "input.txt");
    writeFileSync(path, "hello\n");

    await expect(runCommand({ command: `sed -n 1p ${path}`, cwd: directory })).resolves.toMatchObject({ ok: true, stdout: "hello\n" });
    await expect(runCommand({ command: `sed s/hello/goodbye/ ${path}`, cwd: directory })).resolves.toMatchObject({ ok: true, stdout: "goodbye\n" });
    await expect(runCommand({ command: `rg hello ${path}`, cwd: directory })).resolves.toMatchObject({ ok: true, stdout: "hello\n" });
    await expect(runCommand({ command: `sed -n -e 1p -e s/hello/goodbye/p ${path}`, cwd: directory })).resolves.toMatchObject({ ok: true });
    await expect(runCommand({ command: `sed -i .bak s/hello/goodbye/ ${path}`, cwd: directory })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: `sed -e 1w${join(directory, "output.txt")} ${path}`, cwd: directory })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: `sed -e 1p -e 1w${join(directory, "output.txt")} ${path}`, cwd: directory })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: `find ${directory} -delete`, cwd: directory })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: "git reset --hard", cwd: process.cwd() })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: `git diff --output=${join(directory, "diff.txt")}`, cwd: process.cwd() })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: "git push", cwd: process.cwd() })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: "git clean -fd", cwd: process.cwd() })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: "git checkout -- .", cwd: process.cwd() })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: "npm install", cwd: process.cwd() })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: "npm view react --registry https://example.invalid", cwd: process.cwd() })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: "npm view https://example.invalid/package.tgz", cwd: process.cwd() })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: "go run main.go", cwd: process.cwd() })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: "go list -toolexec sh ./...", cwd: process.cwd() })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: "file --compile magic", cwd: directory })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: `sort -o ${join(directory, "output.txt")} ${path}`, cwd: directory })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: `find ${directory} -exec echo x \\;`, cwd: directory })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: `uniq ${path} ${join(directory, "output.txt")}`, cwd: directory })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
    await expect(runCommand({ command: "rg --hostname-bin sh needle", cwd: directory })).rejects.toMatchObject({ code: "command_argument_not_allowed" });
  });

  it("terminates the complete process group and reports a confirmed timeout", async () => {
    let timeout: BridgeError | undefined;
    try {
      await runCommand({ command: "tail -f /dev/null", cwd: process.cwd(), timeoutMs: 50 });
    } catch (error) {
      timeout = error as BridgeError;
    }

    expect(timeout).toMatchObject({
      code: "command_timeout",
      message: "The tool call exceeded the maximum wait time and was stopped.",
      details: { timeoutMs: 50, tool: "run_command", operationStopped: true },
    });
    const processIds = (timeout?.details as { processIds?: number[] }).processIds ?? [];
    expect(processIds.length).toBeGreaterThan(0);
    for (const pid of processIds) expect(() => process.kill(pid, 0)).toThrow();
  });

  it("loads configured npm, git, and go command names", async () => {
    const allowed = loadAllowedCommands();
    expect(allowed.has("git")).toBe(true);
    expect(allowed.has("go")).toBe(true);
    expect(allowed.has("npm")).toBe(true);

    const npm = await runCommand({ command: "npm --version", cwd: process.cwd() });
    expect(npm.ok).toBe(true);
    expect(npm.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);

    const repository = temporaryDirectory("command-runner-git-");
    execFileSync("git", ["init", "--quiet", "--template=", repository]);
    const git = await runCommand({ command: "git version", cwd: repository });
    expect(git.exitCode).toBe(0);
  }, 30_000);

  it("uses the configured allowlist file for each invocation", async () => {
    const config = join(temporaryDirectory("command-runner-config-"), "commands.json");
    writeFileSync(config, JSON.stringify({ commands: ["echo"] }));
    const previous = process.env.CODEX_COMMAND_ALLOWLIST;
    process.env.CODEX_COMMAND_ALLOWLIST = config;
    try {
      expect((await runCommand({ command: "echo configured", cwd: process.cwd() })).stdout.trim()).toBe("configured");
      await expect(runCommand({ command: "pwd", cwd: process.cwd() })).rejects.toBeInstanceOf(BridgeError);
      writeFileSync(config, JSON.stringify({ commands: ["pwd"] }));
      expect((await runCommand({ command: "pwd", cwd: process.cwd() })).ok).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.CODEX_COMMAND_ALLOWLIST;
      else process.env.CODEX_COMMAND_ALLOWLIST = previous;
    }
  });

  it.each([
    ["ls $(pwd)", "shell expansions"],
    ["cat < input.txt", "redirections"],
    ["cd", "missing directory"],
    ["cd one two", "multiple directories"],
    ["rm -rf .", "not allowlisted"],
    ["bash -c 'echo unsafe'", "not allowlisted"],
  ])("rejects %s (%s)", async (command) => {
    await expect(runCommand({ command, cwd: process.cwd() })).rejects.toBeInstanceOf(BridgeError);
  });
});
