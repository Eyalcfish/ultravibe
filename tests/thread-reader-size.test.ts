import { describe, expect, it } from "vitest";
import { boundHistoryMessages, MAX_HISTORY_RESPONSE_BYTES } from "../src/codex/thread-reader.js";

describe("Codex history response limits", () => {
  it("keeps recent history within the local budget and reports truncation", () => {
    const messages = [
      { text: "old".repeat(MAX_HISTORY_RESPONSE_BYTES), id: "old" },
      { text: "recent", id: "recent" },
    ];

    const result = boundHistoryMessages(messages);

    expect(result.messages.at(-1)).toMatchObject({ id: "recent", text: "recent" });
    expect(Buffer.byteLength(JSON.stringify(result.messages), "utf8")).toBeLessThanOrEqual(MAX_HISTORY_RESPONSE_BYTES);
    expect(result.truncation).toMatchObject({ omittedMessages: 1, strategy: "most_recent" });
  });

  it("truncates one individually oversized message rather than forwarding it", () => {
    const result = boundHistoryMessages([{ text: "x".repeat(MAX_HISTORY_RESPONSE_BYTES * 2), id: "large" }]);

    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].text).toContain("Earlier content truncated by UltraVibe");
    expect(Buffer.byteLength(JSON.stringify(result.messages), "utf8")).toBeLessThanOrEqual(MAX_HISTORY_RESPONSE_BYTES);
    expect(result.truncation).toMatchObject({ omittedMessages: 0, truncatedMessages: 1 });
  });
});
