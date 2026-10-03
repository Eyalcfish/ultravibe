import { BridgeError, executionSettingKeys, type ExecutionOverrides, type ExecutionSettings } from "../types/public-api.js";

export function validateCreateSettings(settings: Partial<ExecutionSettings>): asserts settings is ExecutionSettings {
  const missing = executionSettingKeys.filter((key) => settings[key] === undefined);
  if (missing.length) {
    throw new BridgeError("invalid_execution_configuration", "All execution settings are required for create_chat", { missing });
  }
  validateExecutionValues(settings as ExecutionSettings);
}

export function validateExecutionValues(settings: ExecutionOverrides): void {
  if (settings.model !== undefined && !settings.model.trim()) invalid("model must not be empty");
  if (settings.reasoningEffort !== undefined && !settings.reasoningEffort.trim()) invalid("reasoningEffort must not be empty");
}

export function validateTimeout(timeoutMs: number | undefined): number {
  const value = timeoutMs ?? 120_000;
  if (!Number.isInteger(value) || value < 0) invalid("timeoutMs must be a non-negative integer");
  return value;
}

function invalid(message: string): never {
  throw new BridgeError("invalid_execution_configuration", message);
}
