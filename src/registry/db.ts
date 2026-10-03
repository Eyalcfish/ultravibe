import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type BridgeRegistry = {
  has(chatId: string): boolean;
  register(chatId: string): void;
  close(): void;
};

export function openRegistry(filename: string): BridgeRegistry {
  mkdirSync(dirname(filename), { recursive: true });
  const database = new DatabaseSync(filename);
  database.exec(`
    CREATE TABLE IF NOT EXISTS bridge_chats (
      chat_id TEXT PRIMARY KEY,
      created_via_bridge INTEGER NOT NULL,
      registered_at TEXT NOT NULL
    )
  `);
  const hasStatement = database.prepare("SELECT 1 FROM bridge_chats WHERE chat_id = ? AND created_via_bridge = 1");
  const registerStatement = database.prepare("INSERT OR IGNORE INTO bridge_chats (chat_id, created_via_bridge, registered_at) VALUES (?, 1, ?)");
  return {
    has(chatId) { return Boolean(hasStatement.get(chatId)); },
    register(chatId) { registerStatement.run(chatId, new Date().toISOString()); },
    close() { database.close(); },
  };
}
