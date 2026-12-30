/**
 * Conservative shell-command scanner that extracts explicit file write targets
 * from bash commands (output redirections `>`, `>>`, `1>`, `&>` and `tee`)
 * while ignoring quoted strings, heredocs, fd redirects (`>&2`), `/dev/*`,
 * globs, and unexpanded shell variables.
 */

interface ShellToken {
  kind: "word" | "op";
  value: string;
  quoted: boolean;
}

const IGNORED_TARGETS = new Set([
  "-",
  "/dev/null",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/tty",
]);

function isCandidateFileTarget(raw: string): boolean {
  if (!raw || IGNORED_TARGETS.has(raw)) return false;
  if (raw.startsWith("/dev/")) return false;
  if (raw.startsWith("&")) return false;
  if (raw.startsWith("-")) return false;
  if (/[*?[\]$`()]/.test(raw)) return false;
  return true;
}

function tokenizeBash(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let i = 0;
  const n = command.length;

  const isSpace = (ch: string) => ch === " " || ch === "\t" || ch === "\r";

  while (i < n) {
    const ch = command[i]!;

    if (isSpace(ch)) {
      i++;
      continue;
    }

    // Comment to end of line
    if (ch === "#") {
      while (i < n && command[i] !== "\n") i++;
      continue;
    }

    // Line break acts as command separator
    if (ch === "\n") {
      tokens.push({ kind: "op", value: ";", quoted: false });
      i++;
      continue;
    }

    // Two-character and command operators
    const two = command.slice(i, i + 2);
    const three = command.slice(i, i + 3);

    if (three === "&>>" || three === "1>>" || three === "2>>" || three === "<<<") {
      tokens.push({ kind: "op", value: three, quoted: false });
      i += 3;
      continue;
    }

    if (
      two === ">>" ||
      two === "<<" ||
      two === "&>" ||
      two === ">&" ||
      two === "<&" ||
      two === ">|" ||
      two === "1>" ||
      two === "2>" ||
      two === "&&" ||
      two === "||" ||
      two === ";;"
    ) {
      // Distinguish `1>` / `2>` only when preceded by whitespace or an operator,
      // not inside a word like `foo1>bar` (handled in word scanner).
      tokens.push({ kind: "op", value: two, quoted: false });
      i += 2;
      continue;
    }

    if (ch === ">" || ch === "<" || ch === "|" || ch === ";" || ch === "&") {
      tokens.push({ kind: "op", value: ch, quoted: false });
      i++;
      continue;
    }

    // Word (may include quoted segments)
    let word = "";
    let quoted = false;
    while (i < n) {
      const c = command[i]!;
      if (isSpace(c) || c === "\n" || c === ">" || c === "<" || c === "|" || c === ";" || c === "&") {
        break;
      }
      if (c === "'") {
        quoted = true;
        i++;
        while (i < n && command[i] !== "'") {
          word += command[i]!;
          i++;
        }
        if (i < n && command[i] === "'") i++;
        continue;
      }
      if (c === '"') {
        quoted = true;
        i++;
        while (i < n && command[i] !== '"') {
          if (command[i] === "\\" && i + 1 < n) {
            const next = command[i + 1]!;
            if (next === '"' || next === "\\" || next === "$" || next === "`") {
              word += next;
              i += 2;
              continue;
            }
          }
          word += command[i]!;
          i++;
        }
        if (i < n && command[i] === '"') i++;
        continue;
      }
      if (c === "\\" && i + 1 < n) {
        word += command[i + 1]!;
        i += 2;
        continue;
      }
      word += c;
      i++;
    }

    if (word.length > 0) {
      tokens.push({ kind: "word", value: word, quoted });
    }
  }

  return tokens;
}

const WRITE_REDIRECT_OPS = new Set([">", ">>", ">|", "1>", "1>>", "&>", "&>>"]);
const SEGMENT_SEPARATORS = new Set([";", "|", "&&", "||", "&", ";;"]);

export function extractBashWriteTargets(command: string): string[] {
  if (!command || !command.trim()) return [];

  const tokens = tokenizeBash(command);
  const targets = new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;

    // 1. Output redirections: >, >>, >|, 1>, 1>>, &>, &>>
    if (tok.kind === "op" && WRITE_REDIRECT_OPS.has(tok.value)) {
      const next = tokens[i + 1];
      if (next && next.kind === "word" && isCandidateFileTarget(next.value)) {
        targets.add(next.value);
      }
      continue;
    }

    // 2. `tee` command targets in a command segment
    const isCommandStart =
      i === 0 ||
      (tokens[i - 1]?.kind === "op" && SEGMENT_SEPARATORS.has(tokens[i - 1]!.value));

    if (isCommandStart && tok.kind === "word" && (tok.value === "tee" || tok.value.endsWith("/tee"))) {
      let j = i + 1;
      let endOfOptions = false;
      while (j < tokens.length) {
        const arg = tokens[j]!;
        if (arg.kind === "op") {
          if (SEGMENT_SEPARATORS.has(arg.value)) break;
          // Skip redirection operator + its target word
          j += 2;
          continue;
        }
        if (!endOfOptions && arg.value === "--") {
          endOfOptions = true;
          j++;
          continue;
        }
        if (!endOfOptions && arg.value.startsWith("-")) {
          j++;
          continue;
        }
        if (isCandidateFileTarget(arg.value)) {
          targets.add(arg.value);
        }
        j++;
      }
    }
  }

  return [...targets];
}
