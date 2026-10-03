import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { searchFiles } from "../src/search/runner.js";
import { temporaryDirectory } from "./temp.js";

describe("ripgrep search", () => {
  it("returns matching paths, line numbers, and lines", async () => {
    const directory = temporaryDirectory("search-runner-");
    writeFileSync(join(directory, "one.ts"), "const needle = 1;\nother\nneedle again\n");
    writeFileSync(join(directory, "two.txt"), "needle in text\n");

    const result = await searchFiles({ path: directory, query: "needle", glob: ["*.ts"] });

    expect(result.matchCount).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.matches).toEqual([
      { path: "one.ts", lineNumber: 1, line: "const needle = 1;", type: "match" },
      { path: "one.ts", lineNumber: 3, line: "needle again", type: "match" },
    ]);
  });

  it("supports literal, case-insensitive, and capped searches", async () => {
    const directory = temporaryDirectory("search-runner-");
    writeFileSync(join(directory, "file.txt"), "Needle\nneedle\nneedle\n");

    const result = await searchFiles({ path: directory, query: "Needle", literal: true, caseSensitive: false, maxResults: 2 });

    expect(result.matchCount).toBe(2);
    expect(result.matches).toHaveLength(2);
    expect(result.truncated).toBe(true);
  });

  it("returns an empty result when there are no matches", async () => {
    const directory = temporaryDirectory("search-runner-");
    writeFileSync(join(directory, "file.txt"), "nothing here\n");

    await expect(searchFiles({ path: directory, query: "missing" })).resolves.toMatchObject({ matches: [], matchCount: 0, truncated: false });
  });

  it("ignores host ripgrep configuration", async () => {
    const directory = temporaryDirectory("search-runner-");
    const config = join(directory, "ripgreprc");
    writeFileSync(join(directory, "file.txt"), "needle\n");
    writeFileSync(config, "--glob=!*.txt\n");
    const previous = process.env.RIPGREP_CONFIG_PATH;
    process.env.RIPGREP_CONFIG_PATH = config;
    try {
      await expect(searchFiles({ path: directory, query: "needle" })).resolves.toMatchObject({ matchCount: 1 });
    } finally {
      if (previous === undefined) delete process.env.RIPGREP_CONFIG_PATH;
      else process.env.RIPGREP_CONFIG_PATH = previous;
    }
  });
});
