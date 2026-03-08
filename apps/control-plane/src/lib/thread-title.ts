const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "by",
  "for",
  "from",
  "in",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

function normalizeWord(word: string, index: number): string {
  const cleaned = word.replace(/^[^\w#@/+-]+|[^\w#@/+-]+$/g, "");
  if (!cleaned) return "";

  // Keep identifiers/path-like tokens as-is.
  if (/[A-Z]/.test(cleaned.slice(1)) || cleaned.includes("/") || cleaned.includes("_")) {
    return cleaned;
  }

  const lower = cleaned.toLowerCase();
  if (index > 0 && STOP_WORDS.has(lower)) {
    return lower;
  }
  return `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
}

export function generateThreadTitle(input: string): string {
  const compact = input.replace(/\s+/g, " ").trim();
  if (!compact) return "";

  const firstLine = compact.split(/\r?\n/, 1)[0] ?? compact;
  const firstSentence = firstLine.split(/[.!?](?:\s|$)/, 1)[0]?.trim() ?? firstLine;
  const source = firstSentence || firstLine;

  const words = source
    .split(" ")
    .map((word, index) => normalizeWord(word, index))
    .filter(Boolean)
    .slice(0, 9);

  if (words.length === 0) return "";

  let title = words.join(" ").trim();
  if (title.length > 72) {
    title = `${title.slice(0, 69).trimEnd()}...`;
  }
  return title;
}
