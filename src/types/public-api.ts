export const executionSettingKeys = [
  "model",
  "reasoningEffort",
] as const;

export type ExecutionSettingKey = (typeof executionSettingKeys)[number];

export type ExecutionSettings = {
  model: string;
  reasoningEffort: string;
};

export type ExecutionOverrides = Partial<ExecutionSettings>;

export type CreateChatInput = ExecutionSettings & {
  cwd: string;
  message: string;
  title?: string;
  waitForCompletion?: boolean;
  timeoutMs?: number;
};

export type SendMessageInput = ExecutionOverrides & {
  chatId: string;
  message: string;
  mode?: "inactive_only" | "queue" | "steer";
  waitForCompletion?: boolean;
  timeoutMs?: number;
};

export type GetChatInput = {
  chatId: string;
  search?: string;
  searchMode?: "text" | "regex";
  from?: string;
  to?: string;
  limit?: number;
  afterTurnId?: string;
};

export type GetDeepChatInput = GetChatInput & {
  view?: "full" | "last_turn" | "final_messages" | "recent";
  include?: Array<"user" | "assistant" | "tool_calls" | "tool_results" | "reasoning_summaries">;
};

export type FindChatsInput = {
  scope?: "bridge" | "all";
  query?: string;
  cwd?: string;
  limit?: number;
};

export type SearchInput = {
  path: string;
  query: string;
  caseSensitive?: boolean;
  literal?: boolean;
  glob?: string[];
  hidden?: boolean;
  follow?: boolean;
  contextLines?: number;
  maxResults?: number;
  maxOutputChars?: number;
  timeoutMs?: number;
};

export type McpErrorCode =
  | "cwd_not_absolute"
  | "cwd_not_found"
  | "cwd_not_directory"
  | "search_path_not_absolute"
  | "search_path_not_found"
  | "search_path_invalid"
  | "image_path_not_absolute"
  | "image_path_not_found"
  | "image_path_invalid"
  | "image_format_unsupported"
  | "image_invalid"
  | "image_too_large"
  | "file_path_not_absolute"
  | "file_path_not_found"
  | "file_path_invalid"
  | "file_not_text"
  | "file_read_failed"
  | "file_already_exists"
  | "file_parent_not_found"
  | "file_write_failed"
  | "base64_invalid"
  | "search_failed"
  | "search_timeout"
  | "chat_not_found"
  | "agent_active"
  | "no_active_turn"
  | "active_turn_not_steerable"
  | "invalid_regex"
  | "invalid_date_range"
  | "unsupported_model"
  | "unsupported_setting"
  | "invalid_execution_configuration"
  | "codex_not_running"
  | "codex_app_server_error"
  | "turn_failed"
  | "turn_interrupted"
  | "timeout"
  | "invalid_command"
  | "command_not_allowed"
  | "command_policy_missing"
  | "command_argument_not_allowed"
  | "command_failed"
  | "command_timeout"
  | "command_output_limit"
  | "command_allowlist_error"
  | "path_required"
  | "read_range_invalid"
  | "edit_not_unique"
  | "edit_not_found"
  | "grep_failed"
  | "instruction_queue_full";

export class BridgeError extends Error {
  constructor(
    public readonly code: McpErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

export type PublicChatMessage = {
  role: "user" | "assistant";
  text: string;
  createdAt: string;
};

export type PublicChatStatus = "idle" | "running" | "failed" | "unloaded" | "unknown";

export type PublicChat = {
  status: PublicChatStatus;
  statusDescription: string;
  codexStatus: string;
  messages: PublicChatMessage[];
  truncated?: boolean;
  truncation?: HistoryTruncation;
};

export type PublicDeepMessage = {
  turnId: string;
  role: "user" | "assistant";
  kind: string;
  text: string;
  createdAt: string;
  isFinal?: boolean;
};

export type PublicDeepChat = {
  chatId: string;
  status: PublicChatStatus;
  statusDescription: string;
  codexStatus: string;
  activeTurnId?: string;
  activeTurnStartedAt?: string;
  cwd: string;
  title?: string;
  messages: PublicDeepMessage[];
  truncated?: boolean;
  truncation?: HistoryTruncation;
};

export type HistoryTruncation = {
  maxBytes: number;
  omittedMessages: number;
  truncatedMessages: number;
  strategy: "most_recent";
};
