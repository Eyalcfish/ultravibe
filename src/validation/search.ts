import { BridgeError } from "../types/public-api.js";

export function buildSearch(search: string | undefined, mode: "text" | "regex" = "text"): (text: string) => boolean {
  if (search === undefined) return () => true;
  if (mode === "text") {
    const needle = search.toLocaleLowerCase();
    return (text) => text.toLocaleLowerCase().includes(needle);
  }
  try {
    const expression = new RegExp(search, "i");
    return (text) => expression.test(text);
  } catch (error) {
    throw new BridgeError("invalid_regex", "search is not a valid regular expression", { search, error: String(error) });
  }
}

export function parseDateRange(from: string | undefined, to: string | undefined): { from?: number; to?: number } {
  const parse = (value: string | undefined): number | undefined => {
    if (value === undefined) return undefined;
    const timestamp = Date.parse(value);
    if (!Number.isFinite(timestamp)) throw new BridgeError("invalid_date_range", `Invalid ISO-8601 date: ${value}`, { value });
    return timestamp;
  };
  const range = { from: parse(from), to: parse(to) };
  if (range.from !== undefined && range.to !== undefined && range.from > range.to) {
    throw new BridgeError("invalid_date_range", "from must be earlier than or equal to to", { from, to });
  }
  return range;
}
