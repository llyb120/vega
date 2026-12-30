import { posix } from "node:path";
import { assert } from "./util";

export const SHELL_POLICY_ERROR = "禁止通过命令执行网页交互或控制真实桌面；允许在原绑定客户端用命令冷启动 Chrome（不携带导航 URL），随后必须通过 browser_* 工具的扩展通道操作网页。网页填框和回车应使用 browser_act 的 fill/type/press，员工主任务委派 browser_agent 操作网页。Chrome 已启动后扩展仍不可用，或需要原生对话框时请停止并交给用户处理，不得换脚本、编码、辅助程序或场景绕行。";

// shortcut: literal command checks are not a sandbox; use OS isolation to contain arbitrary executables.
const desktopAutomation = new RegExp([
  String.raw`\b(?:user32(?:\.dll)?|Set(?:Physical)?CursorPos|SendInput|mouse_event|keybd_event|SetForegroundWindow|ShowWindow(?:Async)?|BringWindowToTop|SwitchToThisWindow|(?:Post|Send|SendNotify)Message[AW]?|SendKeys|AppActivate|WScript\.Shell|UIAutomation(?:Client|Types)?|System\.Windows\.(?:Automation|Forms\.(?:Cursor|SendKeys)))\b`,
  String.raw`\b(?:pyautogui|pydirectinput|pynput|pywinauto|win32api|win32gui|AutoHotkey|AutoIt|xdotool|ydotool|wmctrl|cliclick|osascript|CGEventPost|AXUIElementPerformAction|robotjs|nut-js|webbrowser)\b`,
  String.raw`(?:\b(?:Start-Process|saps|start|Invoke-Item|ii|xdg-open|open|gio[ \t]+open|rundll32(?:\.exe)?)\b[ \t]+|\bProcess\]::Start[ \t]*\()[^\r\n;|]*(?:https?://|file://|about:|chrome:|url\.dll[ \t]*,[ \t]*FileProtocolHandler)`,
  String.raw`(?:^|[;&|(\r\n])[ \t]*&?[ \t]*(?:["'][^"'\r\n]*[\\/]|[^\s"';&|()]*[\\/])?["']?(?:chrome|msedge|firefox|brave|chromium|google-chrome)(?:\.exe)?["']?[ \t]+[^\r\n;|]*(?:https?://|file://|about:|chrome:)`,
  String.raw`\b(?:selenium|playwright|puppeteer|chromedriver|msedgedriver|geckodriver|chrome-remote-interface|Input\.(?:dispatchMouseEvent|dispatchKeyEvent|insertText))\b|--remote-debugging-(?:port|pipe)\b`,
  String.raw`-(?:enc|encodedcommand|encodedarguments)\b`,
].join("|"), "i");

const SAFE_READONLY_ABS_PREFIXES = ["/bin/", "/usr/bin/", "/usr/local/bin/", "/sbin/", "/usr/sbin/"];
const CHAIN_WORKSPACE_SUBPATH_RE = /^(.*\/bots\/[a-zA-Z0-9_-]{1,100}\/chains\/[a-zA-Z0-9_-]{1,100})(?:\/.*)?$/;
const CHAIN_WORKSPACE_EXACT_RE = /\/bots\/[a-zA-Z0-9_-]{1,100}\/chains\/[a-zA-Z0-9_-]{1,100}$/;
const MULTI_PATH_MUTATION_CMDS = new Set(["cp", "mv", "ln", "rsync", "scp"]);

function normalizeChainDirIfInside(path: string): string {
  if (!path.startsWith("/")) return path;
  const resolved = posix.resolve(path);
  const match = CHAIN_WORKSPACE_SUBPATH_RE.exec(resolved);
  if (match) return match[1];
  return hasPathTraversal(path) ? resolved : path;
}

function extractTmpLockTarget(absPath: string): string | null {
  if (!absPath.startsWith("/")) return null;
  const resolved = posix.resolve(absPath);
  if (!resolved.startsWith("/tmp/")) return null;
  const parts = resolved.slice("/tmp/".length).split("/").filter(Boolean);
  return parts.length ? `/tmp/${parts[0]}` : null;
}

function isWordBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || /[\s;&|()<>]/.test(ch);
}

/**
 * Parse one shell word starting at `start`, expanding known POSIX `$VAR` / `${VAR}` bindings outside single quotes.
 * Returns `value: null` when the word contains command substitutions, unknown variables, or unterminated quotes,
 * while still advancing `end` accurately across the word.
 */
function parseShellWord(
  s: string,
  start: number,
  vars: ReadonlyMap<string, string>,
  windows: boolean,
): { value: string | null; end: number; raw: string; quoted: boolean } | null {
  if (start >= s.length || isWordBoundaryChar(s[start])) return null;
  let i = start;
  let out = "";
  let unresolved = false;
  let quoted = false;
  let quote: "" | "'" | '"' = "";

  const tryExpandPosixVar = (): boolean => {
    if (s[i + 1] === "(") {
      unresolved = true;
      const end = findCommandSubEnd(s, i + 2, false);
      i = end >= 0 ? end + 1 : s.length;
      return true;
    }
    if (s[i + 1] === "{") {
      const braced = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(s.slice(i));
      if (braced) {
        if (vars.has(braced[1])) out += vars.get(braced[1])!;
        else unresolved = true;
        i += braced[0].length;
        return true;
      }
      unresolved = true;
      const close = s.indexOf("}", i + 2);
      i = close >= 0 ? close + 1 : s.length;
      return true;
    }
    const simple = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(s.slice(i));
    if (simple) {
      if (vars.has(simple[1])) out += vars.get(simple[1])!;
      else unresolved = true;
      i += simple[0].length;
      return true;
    }
    if (/^\$[0-9@*#?$-]/.test(s.slice(i))) {
      unresolved = true;
      i += 2;
      return true;
    }
    return false;
  };

  while (i < s.length) {
    const ch = s[i];
    if (quote === "'") {
      if (windows && ch === "'" && s[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      if (ch === "'") {
        quote = "";
        i++;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    if (quote === '"') {
      if (windows) {
        if (ch === "`" && i + 1 < s.length) {
          out += s[i + 1];
          i += 2;
          continue;
        }
        if (ch === "$") {
          unresolved = true;
          i++;
          continue;
        }
      } else {
        if (ch === "\\" && i + 1 < s.length) {
          out += s[i + 1];
          i += 2;
          continue;
        }
        if (ch === "`") {
          unresolved = true;
          const end = s.indexOf("`", i + 1);
          i = end > i ? end + 1 : s.length;
          continue;
        }
        if (ch === "$" && tryExpandPosixVar()) continue;
      }
      if (ch === '"') {
        quote = "";
        i++;
        continue;
      }
      out += ch;
      i++;
      continue;
    }

    // Outside quotes
    if (isWordBoundaryChar(ch)) break;
    if (ch === "'" || ch === '"') {
      quote = ch;
      quoted = true;
      i++;
      continue;
    }
    if (windows) {
      if (ch === "`" && i + 1 < s.length) {
        out += s[i + 1];
        i += 2;
        continue;
      }
      if (ch === "$") {
        unresolved = true;
        i++;
        continue;
      }
    } else {
      if (ch === "\\" && i + 1 < s.length) {
        out += s[i + 1];
        i += 2;
        continue;
      }
      if (ch === "`") {
        unresolved = true;
        const end = s.indexOf("`", i + 1);
        i = end > i ? end + 1 : s.length;
        continue;
      }
      if (ch === "$" && tryExpandPosixVar()) continue;
    }
    out += ch;
    i++;
  }
  if (quote !== "") unresolved = true;
  return { value: unresolved ? null : out, end: i, raw: s.slice(start, i), quoted };
}

/**
 * Strip safe leading comments, `set -...`, `export VAR=...`, and bare `VAR=...` preamble statements
 * (terminated by `;`, `&&`, or newline) while recording resolved literal variable bindings.
 */
function stripLeadingPreamble(
  command: string,
  windows: boolean,
  vars: Map<string, string>,
): { script: string; strippedVars: Set<string> } {
  let script = command.trim();
  const strippedVars = new Set<string>();
  for (;;) {
    if (!windows) {
      const strippedComment = script.replace(/^#[^\r\n]*(?:\r?\n)\s*/, "");
      if (strippedComment !== script) { script = strippedComment; continue; }
    }
    const strippedSet = script.replace(/^set(?:[ \t]+(?:-[a-z]+(?:[ \t]+[a-z]+)?))+[ \t]*(?:&&|;|\r?\n)\s*/, "");
    if (strippedSet !== script) { script = strippedSet; continue; }
    if (!windows) {
      let pos = 0;
      const expMatch = /^export[ \t]+/.exec(script);
      if (expMatch) pos = expMatch[0].length;
      const pending: Array<{ name: string; value: string | null }> = [];
      let valid = false;
      while (pos < script.length) {
        const assign = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(script.slice(pos));
        if (!assign) break;
        const name = assign[1];
        const valStart = pos + assign[0].length;
        let value: string | null = "";
        let nextPos = valStart;
        if (valStart < script.length && !isWordBoundaryChar(script[valStart])) {
          const tempVars = new Map(vars);
          for (const item of pending) {
            if (item.value !== null) tempVars.set(item.name, item.value);
            else tempVars.delete(item.name);
          }
          const word = parseShellWord(script, valStart, tempVars, false);
          if (!word) break;
          value = word.value;
          nextPos = word.end;
        }
        pending.push({ name, value });
        pos = nextPos;
        const sep = /^[ \t]*(?:&&|;|\r?\n)\s*/.exec(script.slice(pos));
        if (sep) {
          pos += sep[0].length;
          valid = true;
          break;
        }
        const ws = /^[ \t]+/.exec(script.slice(pos));
        if (!ws) break;
        pos += ws[0].length;
      }
      // Only strip assignments whose values resolved statically; keep dynamic assignments
      // (e.g. `D=$(mktemp -d);` or `D=$(rm -rf ...);`) intact for full downstream inspection.
      if (valid && pending.length > 0 && pending.every((item) => item.value !== null)) {
        for (const item of pending) {
          vars.set(item.name, item.value!);
          strippedVars.add(item.name);
        }
        script = script.slice(pos);
        continue;
      }
    }
    break;
  }
  return { script, strippedVars };
}

function hasUnexpandedPosixDollar(text: string): boolean {
  if (!text.includes("$")) return false;
  let quote: "" | "'" | '"' = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = "";
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) { i++; continue; }
    if (quote === '"') {
      if (ch === '"') { quote = ""; continue; }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "$" && /^\$(?:\{|[A-Za-z0-9_@*#?$-]|\()/.test(text.slice(i))) return true;
  }
  return false;
}

function hasTrackedVarReassignment(text: string, vars: ReadonlyMap<string, string>): boolean {
  if (!vars.size) return false;
  for (const match of text.matchAll(/(?:^|[;&|(\s])([A-Za-z_][A-Za-z0-9_]*)=/g)) {
    if (vars.has(match[1])) return true;
  }
  return false;
}

/**
 * Strip POSIX heredoc body lines so embedded script source (e.g. `cat > $TMPDIR/q.mjs <<'EOF' ... EOF`)
 * is not misparsed as shell redirections or shell `cd` commands.
 * Unterminated heredocs or unquoted heredocs containing command substitutions mark `unsafe: true`.
 */
function stripPosixHeredocBodies(script: string): { text: string; unsafe: boolean } {
  const lines = script.split("\n");
  const out: string[] = [];
  const pending: Array<{ delim: string; stripTabs: boolean; quoted: boolean }> = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx];
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (pending.length > 0) {
      const active = pending[0];
      const checkLine = active.stripTabs ? line.replace(/^\t+/, "") : line;
      if (checkLine === active.delim) {
        pending.shift();
      } else if (!active.quoted && (line.includes("$(") || line.includes("`"))) {
        return { text: script, unsafe: true };
      }
      continue;
    }

    out.push(rawLine);
    let quote: "" | "'" | '"' = "";
    let inToken = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote === "'") {
        if (ch === "'") quote = "";
        continue;
      }
      if (quote === '"') {
        if (ch === "\\" && i + 1 < line.length) { i++; continue; }
        if (ch === '"') quote = "";
        continue;
      }
      if (!inToken && ch === "#") break;
      if (ch === "\\" && i + 1 < line.length) { inToken = true; i++; continue; }
      if (ch === "'" || ch === '"') { quote = ch; inToken = true; continue; }
      if (ch === " " || ch === "\t" || ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")") {
        inToken = false;
        continue;
      }
      if (ch === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
        const stripTabs = line[i + 2] === "-";
        let j = i + (stripTabs ? 3 : 2);
        while (j < line.length && (line[j] === " " || line[j] === "\t")) j++;
        let delim = "";
        let delimQuoted = false;
        let dq: "" | "'" | '"' = "";
        while (j < line.length) {
          const c = line[j];
          if (dq === "'") {
            if (c === "'") { dq = ""; j++; continue; }
            delim += c; j++; continue;
          }
          if (dq === '"') {
            if (c === "\\" && j + 1 < line.length) { delim += line[j + 1]; j += 2; continue; }
            if (c === '"') { dq = ""; j++; continue; }
            delim += c; j++; continue;
          }
          if (isWordBoundaryChar(c)) break;
          if (c === "'" || c === '"') { dq = c; delimQuoted = true; j++; continue; }
          if (c === "\\" && j + 1 < line.length) { delimQuoted = true; delim += line[j + 1]; j += 2; continue; }
          delim += c;
          j++;
        }
        if (!delim || dq !== "") return { text: script, unsafe: true };
        pending.push({ delim, stripTabs, quoted: delimQuoted });
        i = j - 1;
        inToken = false;
        continue;
      }
      inToken = true;
    }
  }
  if (pending.length > 0) return { text: script, unsafe: true };
  return { text: out.join("\n"), unsafe: false };
}

/** Expand known `$VAR` / `${VAR}` bindings in POSIX script text outside single quotes. */
function expandKnownVarsInPosixText(text: string, vars: ReadonlyMap<string, string>): string {
  if (!vars.size || !text.includes("$")) return text;
  let out = "";
  let quote: "" | "'" | '"' = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = "";
      out += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      out += ch + text[i + 1];
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') { quote = ""; out += ch; continue; }
    } else {
      if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
    }
    if (ch === "$") {
      if (text[i + 1] === "{") {
        const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(text.slice(i));
        if (m && vars.has(m[1])) {
          out += vars.get(m[1])!;
          i += m[0].length - 1;
          continue;
        }
      } else {
        const m = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(i));
        if (m && vars.has(m[1])) {
          out += vars.get(m[1])!;
          i += m[0].length - 1;
          continue;
        }
      }
    }
    out += ch;
  }
  return out;
}

type PosixWriteSegmentItem =
  | { kind: "scope_push" }
  | { kind: "scope_pop" }
  | {
      kind: "segment";
      tokens: string[];
      unresolvedTokens: boolean;
      writeRedirects: Array<string | null>;
      hasTraversal: boolean;
      hasHome: boolean;
      hasMutatingNested: boolean;
    };

function hasPathTraversal(text: string): boolean {
  return /(?:^|[/\\])\.\.(?:$|[/\\])/.test(text);
}

function hasTildeHomeRef(text: string): boolean {
  return /^~(?:\/|$)/.test(text);
}

/**
 * Parse a heredoc-stripped POSIX script into command segments while separating output redirections
 * from read-only segments and checking nested command substitutions for mutations.
 */
function parsePosixWriteSegments(
  script: string,
  initialVars: ReadonlyMap<string, string>,
): PosixWriteSegmentItem[] | null {
  const s = script.trim();
  if (!s) return [];
  const vars = new Map(initialVars);
  const items: PosixWriteSegmentItem[] = [];
  let tokens: string[] = [];
  let writeRedirects: Array<string | null> = [];
  let unresolvedTokens = false;
  let hasTraversal = false;
  let hasHome = false;
  let hasMutatingNested = false;
  let i = 0;

  const flushSegment = () => {
    if (!tokens.length && !writeRedirects.length && !hasHome && !hasMutatingNested) return;
    // Track mid-script simple variable assignments (`OUT=$TMPDIR/a.txt`) when there are no redirects.
    if (!writeRedirects.length && !hasMutatingNested && tokens.length >= 1) {
      const startIdx = tokens[0] === "export" && tokens.length >= 2 ? 1 : 0;
      const allAssigns = tokens.slice(startIdx).every((tok) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok));
      if (allAssigns) {
        for (const tok of tokens.slice(startIdx)) {
          const eq = tok.indexOf("=");
          const name = tok.slice(0, eq);
          if (unresolvedTokens) vars.delete(name);
          else vars.set(name, tok.slice(eq + 1));
        }
        tokens = [];
        writeRedirects = [];
        unresolvedTokens = false;
        hasTraversal = false;
        hasHome = false;
        hasMutatingNested = false;
        return;
      }
    }
    items.push({
      kind: "segment",
      tokens,
      unresolvedTokens,
      writeRedirects,
      hasTraversal,
      hasHome,
      hasMutatingNested,
    });
    tokens = [];
    writeRedirects = [];
    unresolvedTokens = false;
    hasTraversal = false;
    hasHome = false;
    hasMutatingNested = false;
  };

  const inspectNested = (inner: string) => {
    if (!isReadOnlyShellProbe(inner, { windows: false })) {
      hasMutatingNested = true;
    }
  };

  while (i < s.length) {
    const ch = s[i];
    if (ch === " " || ch === "\t") { i++; continue; }
    if (ch === "#") {
      flushSegment();
      while (i < s.length && s[i] !== "\n" && s[i] !== "\r") i++;
      continue;
    }
    if (ch === "\\" && (s[i + 1] === "\n" || (s[i + 1] === "\r" && s[i + 2] === "\n"))) {
      i += s[i + 1] === "\r" ? 3 : 2;
      continue;
    }
    if (ch === "\r" || ch === "\n" || ch === ";") {
      flushSegment();
      i++;
      continue;
    }
    if (ch === "|" || ch === "&") {
      // Check `&>` / `&>>` combined stdout+stderr redirection before treating `&` as a separator.
      if (ch === "&" && s[i + 1] === ">") {
        const opLen = s[i + 2] === ">" ? 3 : 2;
        let j = i + opLen;
        while (j < s.length && (s[j] === " " || s[j] === "\t")) j++;
        const target = parseShellWord(s, j, vars, false);
        if (!target) return null;
        if (target.value !== "/dev/null") {
          writeRedirects.push(target.value);
          if ((target.value && hasPathTraversal(target.value)) || hasPathTraversal(target.raw)) hasTraversal = true;
          if (!target.quoted && hasTildeHomeRef(target.raw)) hasHome = true;
        }
        i = target.end;
        continue;
      }
      flushSegment();
      if (s[i + 1] === ch) i += 2;
      else i++;
      continue;
    }
    if (ch === "(") {
      flushSegment();
      items.push({ kind: "scope_push" });
      i++;
      continue;
    }
    if (ch === ")") {
      flushSegment();
      items.push({ kind: "scope_pop" });
      i++;
      continue;
    }
    if (ch === "{" || ch === "}") {
      flushSegment();
      i++;
      continue;
    }

    // Input redirections (`<<`, `<<-`, `<<<`, `<`) — consume target without adding to writeRedirects.
    if (ch === "<" || (ch >= "0" && ch <= "9" && s[i + 1] === "<")) {
      let j = ch === "<" ? i : i + 1;
      if (s[j + 1] === "<") j += s[j + 2] === "<" || s[j + 2] === "-" ? 3 : 2;
      else j += 1;
      while (j < s.length && (s[j] === " " || s[j] === "\t")) j++;
      const target = parseShellWord(s, j, vars, false);
      if (!target) { i = j; continue; }
      if (!target.quoted && hasTildeHomeRef(target.raw)) hasHome = true;
      i = target.end;
      continue;
    }

    // Output redirections (`>`, `>>`, `>|`, `1>`, `2>`, `2>&1`, `1>&2`, etc.)
    const redirMatch = /^(?:[0-9]?(?:>&[0-9]|>>?\|?))/.exec(s.slice(i));
    if (redirMatch && (ch === ">" || (ch >= "0" && ch <= "9" && s[i + 1] === ">"))) {
      const op = redirMatch[0];
      if (op.includes(">&")) {
        i += op.length;
        continue;
      }
      let j = i + op.length;
      while (j < s.length && (s[j] === " " || s[j] === "\t")) j++;
      const target = parseShellWord(s, j, vars, false);
      if (!target) return null;
      if (target.value !== "/dev/null") {
        writeRedirects.push(target.value);
        if ((target.value && hasPathTraversal(target.value)) || hasPathTraversal(target.raw)) hasTraversal = true;
        if (!target.quoted && hasTildeHomeRef(target.raw)) hasHome = true;
      }
      i = target.end;
      continue;
    }

    // Command/argument word
    const wordStart = i;
    // Inspect any $(...) or backticks inside this word for nested mutations before consuming.
    let scan = wordStart;
    let scanQ: "" | "'" | '"' = "";
    while (scan < s.length) {
      const c = s[scan];
      if (scanQ === "'") {
        if (c === "'") scanQ = "";
        scan++;
        continue;
      }
      if (scanQ === '"') {
        if (c === "\\" && scan + 1 < s.length) { scan += 2; continue; }
        if (c === "$" && s[scan + 1] === "(") {
          const end = findCommandSubEnd(s, scan + 2, false);
          if (end >= 0) { inspectNested(s.slice(scan + 2, end)); scan = end + 1; continue; }
          hasMutatingNested = true;
          break;
        }
        if (c === "`") {
          const end = s.indexOf("`", scan + 1);
          if (end > scan) { inspectNested(s.slice(scan + 1, end)); scan = end + 1; continue; }
          hasMutatingNested = true;
          break;
        }
        if (c === '"') scanQ = "";
        scan++;
        continue;
      }
      if (isWordBoundaryChar(c)) break;
      if (c === "\\" && scan + 1 < s.length) { scan += 2; continue; }
      if (c === "'" || c === '"') { scanQ = c; scan++; continue; }
      if (c === "$" && s[scan + 1] === "(") {
        const end = findCommandSubEnd(s, scan + 2, false);
        if (end >= 0) { inspectNested(s.slice(scan + 2, end)); scan = end + 1; continue; }
        hasMutatingNested = true;
        break;
      }
      if (c === "`") {
        const end = s.indexOf("`", scan + 1);
        if (end > scan) { inspectNested(s.slice(scan + 1, end)); scan = end + 1; continue; }
        hasMutatingNested = true;
        break;
      }
      scan++;
    }
    const word = parseShellWord(s, wordStart, vars, false);
    if (!word) return null;
    if (word.value === null) {
      unresolvedTokens = true;
      tokens.push(word.raw);
    } else {
      tokens.push(word.value);
      if (hasPathTraversal(word.value)) hasTraversal = true;
    }
    if (!word.quoted && hasTildeHomeRef(word.raw)) hasHome = true;
    i = word.end;
  }
  flushSegment();
  return items;
}

// Planning needs an explicit source destination. A workspace lock alone says
// nothing about whether a command implements a code change.
export function shellWritesSource(command: string, sourcePath: (path: string) => boolean): boolean {
  let dir = "";
  const isSource = (path: string) => sourcePath(dir && !posix.isAbsolute(path) ? posix.join(dir, path) : path);
  const items = parsePosixWriteSegments(command, new Map());
  return items?.some(item => {
    if (item.kind !== "segment") return false;
    if (item.writeRedirects.some(path => path && isSource(path))) return true;
    const [exe, ...args] = stripCommandPrefixes(item.tokens);
    const cmd = posix.basename(exe || "");
    if (cmd === "cd" && args.length) {
      const target = args.at(-1)!;
      dir = posix.isAbsolute(target) ? target : posix.join(dir, target);
      return false;
    }
    if (cmd === "sed" || cmd === "perl") return isMutatingSegment(item.tokens) && args.some(isSource);
    if (cmd === "tee") return args.some(isSource);
    if (cmd === "cp" || cmd === "mv") return !!args.length && isSource(args.at(-1)!);
    if (cmd === "curl" || cmd === "wget") {
      const flag = cmd === "curl" ? "-o" : "-O";
      return args.some((arg, i) => i > 0 && args[i - 1] === flag && isSource(arg));
    }
    return false;
  }) ?? false;
}

/**
 * Segment-aware POSIX write-target analysis for cloud `scopeCwd` confinement:
 * distinguishes actual write targets (output redirects & mutating commands) from read-only external
 * `cd` / path references (e.g. `cat > $TMPDIR/q.mjs ...; cd /app/.output/server && node $TMPDIR/q.mjs`).
 */
function analyzePosixWriteTargets(
  cleanedScript: string,
  vars: ReadonlyMap<string, string>,
  base: string,
  containerRoot: boolean,
): string | null {
  const items = parsePosixWriteSegments(cleanedScript, vars);
  if (!items || !items.length) return null;
  const insideBase = (p: string) => p === base || p.startsWith(base + "/");
  const cwdStack: Array<string | null> = [base];
  const writeTargets = new Set<string>();

  for (const item of items) {
    if (item.kind === "scope_push") {
      cwdStack.push(cwdStack[cwdStack.length - 1]);
      continue;
    }
    if (item.kind === "scope_pop") {
      if (cwdStack.length > 1) cwdStack.pop();
      continue;
    }
    if (item.hasHome || item.hasMutatingNested) return null;

    const currentDir = cwdStack[cwdStack.length - 1];
    const stripped = stripCommandPrefixes(item.tokens);
    const cmd = stripped[0]?.toLowerCase().replace(/^.*[/\\]/, "") || "";
    const args = stripped.slice(1);

    const isCd = CD_COMMAND_NAMES.has(cmd);
    const hasRedirects = item.writeRedirects.length > 0;
    const isMut = !isCd && isMutatingSegment(item.tokens);

    if (hasRedirects || isMut) {
      // Any mutation after leaving `base` (e.g. `echo ok && cd /tmp && touch a`) fails confinement conservatively;
      // for non-container chain workspaces, subdirectories inside `base` (e.g. `cd $WS/shots && curl -o ...`) stay confined.
      if (!currentDir || (containerRoot ? currentDir !== base : !insideBase(currentDir))) return null;
      if (item.hasTraversal) return null;

      for (const target of item.writeRedirects) {
        if (!target) return null;
        if (target.startsWith("/")) {
          const resolved = posix.resolve(target);
          if (insideBase(resolved)) {
            if (containerRoot) {
              const child = extractChildProjectDir(base, resolved);
              if (!child) return null;
              writeTargets.add(child);
            } else {
              writeTargets.add(base);
            }
          } else {
            const tmpTarget = extractTmpLockTarget(resolved);
            if (!tmpTarget) return null;
            writeTargets.add(tmpTarget);
          }
        } else {
          if (containerRoot && target.includes("/")) return null;
          writeTargets.add(base);
        }
      }

      if (isMut) {
        if (item.unresolvedTokens) return null;
        const baseAbsPaths: string[] = [];
        const tmpAbsPaths: string[] = [];
        let hasRelativeNonFlag = false;
        let hasRelativeSubdir = false;

        for (let idx = 0; idx < args.length; idx++) {
          const arg = args[idx];
          if (!arg) continue;
          if (/^[a-z][a-z0-9+.-]*:\/\//i.test(arg)) continue;
          // Handle `git -C <dir>` explicitly on mutating git commands.
          if ((cmd === "git" || cmd === "git.exe") && (arg === "-C" || (arg.startsWith("-C") && arg.length > 2))) {
            const dirArg = arg === "-C" ? args[++idx] : arg.slice(2);
            if (!dirArg || !dirArg.startsWith("/")) return null;
            const resolved = posix.resolve(dirArg);
            if (!insideBase(resolved)) return null;
            baseAbsPaths.push(resolved);
            continue;
          }
          let candidate: string | null = null;
          const eqIdx = arg.indexOf("=/");
          if (arg.startsWith("/")) {
            candidate = arg;
          } else if (eqIdx >= 0) {
            candidate = arg.slice(eqIdx + 1);
          } else if (arg.startsWith("-")) {
            if (/^-[oO]\//.test(arg)) candidate = arg.slice(2);
          } else {
            hasRelativeNonFlag = true;
            if (/^(?:\.\/)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]/.test(arg)) hasRelativeSubdir = true;
          }
          if (candidate) {
            if (candidate === "/dev/null" || SAFE_READONLY_ABS_PREFIXES.some((pre) => candidate!.startsWith(pre))) {
              continue;
            }
            const resolved = posix.resolve(candidate);
            if (insideBase(resolved)) {
              baseAbsPaths.push(resolved);
            } else {
              const tmpTarget = extractTmpLockTarget(resolved);
              if (tmpTarget) tmpAbsPaths.push(tmpTarget);
              else return null;
            }
          }
        }

        if (tmpAbsPaths.length > 0 && baseAbsPaths.length === 0) {
          for (const tp of tmpAbsPaths) writeTargets.add(tp);
          if (MULTI_PATH_MUTATION_CMDS.has(cmd) && hasRelativeNonFlag) {
            writeTargets.add(base);
          }
        } else if (containerRoot) {
          if (baseAbsPaths.length > 0) {
            for (const p of baseAbsPaths) {
              const child = extractChildProjectDir(base, p);
              if (!child) return null;
              writeTargets.add(child);
            }
          } else if (hasRelativeSubdir) {
            return null;
          } else {
            writeTargets.add(base);
          }
        } else {
          writeTargets.add(base);
        }
      }
    }

    if (isCd) {
      if (cmd === "pushd") {
        cwdStack[cwdStack.length - 1] = null;
      } else {
        const dirArg = args.find((a) => !a.startsWith("-"));
        if (dirArg && dirArg.startsWith("/") && !hasPathTraversal(dirArg)) {
          cwdStack[cwdStack.length - 1] = posix.resolve(dirArg);
        } else {
          cwdStack[cwdStack.length - 1] = null;
        }
      }
    }
  }

  return writeTargets.size === 1 ? [...writeTargets][0] : null;
}

function extractChildProjectDir(base: string, target: string): string | null {
  if (target === base) return null;
  if (!target.startsWith(base + "/")) return null;
  const parts = target.slice(base.length + 1).split("/").filter(Boolean);
  if (!parts.length) return null;
  if (parts[0] === "bots") {
    // <base>/bots/<emp>/chains/<tid>/... -> lock <base>/bots/<emp>/chains/<tid>
    if (parts[2] === "chains" && parts.length >= 4) return `${base}/bots/${parts[1]}/chains/${parts[3]}`;
    // <base>/bots/<emp>/shared/<repo>/... -> lock <base>/bots/<emp>/shared/<repo>
    if (parts[2] === "shared" && parts.length >= 4) return `${base}/bots/${parts[1]}/shared/${parts[3]}`;
    return null;
  }
  // If path points directly to a file in the container root (single segment with no trailing slash),
  // it does not identify a child project directory.
  if (parts.length < 2) return null;
  return `${base}/${parts[0]}`;
}

// Extracts an explicit leading target directory for workspace locking and rejects relative/wrong-platform
// directory changes (`cd` / `Set-Location` / `git -C`). Pathless, piped, and compound commands return null
// and fall back to device-scoped locking — unless `scopeCwd` is supplied for a cloud-isolated workspace
// and the command's write targets are provably confined to `scopeCwd` or an isolated `/tmp/<name>` target.
export function explicitShellDirectory(
  command: string,
  windows: boolean,
  scopeCwd?: string,
  opts?: { containerRoot?: boolean },
): string | null {
  const base = scopeCwd?.replace(/\/+$/, "");
  const vars = new Map<string, string>();
  if (!windows && base && !opts?.containerRoot && CHAIN_WORKSPACE_EXACT_RE.test(base)) {
    const chainTmp = `${base}/.tmp`;
    vars.set("TMPDIR", chainTmp);
    vars.set("TMP", chainTmp);
    vars.set("TEMP", chainTmp);
  }
  const { script, strippedVars } = stripLeadingPreamble(command, windows, vars);
  const absolute = windows ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i : /^\//;
  const error = "切换目录（cd / Set-Location / git -C）必须使用执行端的绝对路径，不依赖隐式当前目录。本步未执行";
  const prefix =
    /^(?:cd[ \t]+(?:-[LP][ \t]+)?(?:--[ \t]+)?|Set-Location[ \t]+(?:-LiteralPath[ \t]+|-Path[ \t]+)?)/i.exec(script) ||
    /^[gG][iI][tT][ \t]+-C[ \t]+/.exec(script);
  if (prefix) {
    const word = parseShellWord(script, prefix[0].length, vars, windows);
    const validEnd = word && (word.end >= script.length || /[\s;&|]/.test(script[word.end]));
    const path = validEnd ? word.value : null;
    if (path && absolute.test(path)) {
      return windows ? path : normalizeChainDirIfInside(path);
    }
    // Dynamic/variable-expanded `cd` arguments (e.g. `cd $UNKNOWN/foo`, `export WS=rel; cd $WS/shots`, `WS=/a; cd $OTHER/b`)
    // fall back safely to `null`; only literal relative or wrong-platform leading `cd` rejects.
    if (word && /[$`]/.test(word.raw)) return null;
    assert(false, error);
  }
  if (!windows) {
    // Support leading `mkdir -p <absDir> && cd <absDir>` (including leading var bindings like `D=/root/task; mkdir -p $D/shots && cd $D/shots`).
    const mkPrefix = /^mkdir[ \t]+-p[ \t]+/.exec(script);
    if (mkPrefix) {
      const mkWord = parseShellWord(script, mkPrefix[0].length, vars, false);
      if (mkWord) {
        const afterMk = script.slice(mkWord.end);
        const cdFollow = /^[ \t]*(?:&&|;|\r?\n)[ \t]*cd[ \t]+(?:-[LP][ \t]+)?(?:--[ \t]+)?/.exec(afterMk);
        if (cdFollow) {
          const cdWord = parseShellWord(afterMk, cdFollow[0].length, vars, false);
          const validCdEnd = cdWord && (cdWord.end >= afterMk.length || /[\s;&|]/.test(afterMk[cdWord.end]));
          const cdPath = validCdEnd ? cdWord.value : null;
          if (cdPath && absolute.test(cdPath) && mkWord.value && absolute.test(mkWord.value)) {
            const mkNorm = posix.resolve(mkWord.value);
            const cdNorm = posix.resolve(cdPath);
            if (mkNorm === cdNorm || mkNorm.startsWith(cdNorm + "/")) return normalizeChainDirIfInside(cdNorm);
            if (cdNorm.startsWith(mkNorm + "/")) return normalizeChainDirIfInside(mkNorm);
          }
        }
        // Isolated `/tmp/<subdir>` mkdir scripts without touching paths outside `/tmp`.
        const tmpDir = mkWord.value;
        const sepAfterMk = /^[ \t]*(?:&&|;|\r?\n)/.test(afterMk);
        if (sepAfterMk && tmpDir && /^\/tmp\/[^/\s]+/.test(tmpDir)) {
          const strippedTmp = stripPosixHeredocBodies(script);
          if (!strippedTmp.unsafe) {
            const expandedTmp = expandKnownVarsInPosixText(strippedTmp.text, vars);
            if (!/(?:^|[/\s'"])\.\.(?:$|[/\s'"])/.test(expandedTmp)) {
              const withoutUrls = expandedTmp.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"`]+/gi, " ");
              const hasTmpMidDirChange = /(?:^|[;&|(\r\n])[ \t]*(?:cd|pushd|git[ \t]+-C)\b/i.test(withoutUrls);
              if (!hasTmpMidDirChange && !/(?:^|[\s'"=<>])~(?:\/|[\s'"`]|$)/.test(withoutUrls)) {
                const absRefs = [...withoutUrls.matchAll(/(?:^|[\s=<>])['"]?(\/[^\s'"`;|&)]+)/g)].map((m) => m[1]);
                if (absRefs.length > 0 && absRefs.every((p) => p === "/tmp" || p.startsWith("/tmp/") || p === "/dev/null")) {
                  return tmpDir;
                }
              }
            }
          }
        }
      }
    }
    if (base && base.startsWith("/") && base.length > 1) {
      const stripped = stripPosixHeredocBodies(script);
      if (stripped.unsafe) return null;
      const expanded = expandKnownVarsInPosixText(stripped.text, vars);
      const canUseFastPath =
        !(strippedVars.size > 0 && hasUnexpandedPosixDollar(expanded)) &&
        !hasTrackedVarReassignment(stripped.text, vars);
      if (canUseFastPath) {
        const withoutUrls = expanded.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"`]+/gi, " ");
        const hasTraversal = /(?:^|[/\s'"=])\.\.(?:$|[/\s'"])/.test(withoutUrls);
        const hasHome = /(?:^|[\s'"=<>])~(?:\/|[\s'"`]|$)/.test(withoutUrls);
        const hasMidDirChange = /(?:^|[;&|(\r\n])[ \t]*(?:cd|pushd|git[ \t]+-C)\b/i.test(withoutUrls);
        if (!hasTraversal && !hasHome && !hasMidDirChange) {
          const insideBase = (p: string) => p === base || p.startsWith(base + "/");
          const redirects = [...withoutUrls.matchAll(/>+?[ \t]*['"]?(\/[^\s'"`;|&)]+)/g)].map((m) => m[1]);
          const redirectsSafe = redirects.every((p) => p === "/dev/null" || insideBase(p));
          const absRefs = [...withoutUrls.matchAll(/(?:^|[\s=<>])['"]?(\/[^\s'"`;|&)]+)/g)].map((m) => m[1]);
          const refsSafe = absRefs.every((p) => p === "/dev/null" || insideBase(p) || SAFE_READONLY_ABS_PREFIXES.some((pre) => p.startsWith(pre)));
          if (redirectsSafe && refsSafe) {
            if (!opts?.containerRoot) return base;
            // For a multi-task container root (e.g. user workspace root), avoid claiming the container root
            // when the command actually targets a specific child project directory or unknown relative subpaths.
            const scopedRefs = [...redirects, ...absRefs].filter(
              (p) => p !== "/dev/null" && !SAFE_READONLY_ABS_PREFIXES.some((pre) => p.startsWith(pre)),
            );
            if (scopedRefs.length > 0) {
              const children = new Set<string>();
              for (const ref of scopedRefs) {
                const child = extractChildProjectDir(base, ref);
                if (!child) return null;
                children.add(child);
              }
              if (children.size === 1) return [...children][0];
              return null;
            }
            // No absolute workspace refs: allow container-root scoping only for flat commands (no relative subpaths like foo/bar).
            const withoutSafeDevNull = withoutUrls.replace(/\b[12]?>>?[ \t]*\/dev\/null\b/g, " ");
            const hasRelativeSubdirRef = /(?:^|[\s=<>'"])(?:\.\/)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]/.test(withoutSafeDevNull);
            if (!hasRelativeSubdirRef) return base;
          }
        }
      }
      // Segment-level write-target confinement: allows read-only external `cd`/reads while confining
      // actual writes (e.g. `$TMPDIR/q.mjs` or `/tmp/an.mjs`) without escalating to wildcard locks.
      return analyzePosixWriteTargets(stripped.text, vars, base, !!opts?.containerRoot);
    }
  }
  return null;
}

const GIT_ALWAYS_READONLY = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "ls-remote",
  "cat-file", "describe", "shortlog", "blame", "merge-base", "for-each-ref",
  "name-rev", "show-ref", "symbolic-ref", "rev-list", "count-objects", "help",
]);
const GIT_BRANCH_READONLY_FLAGS = new Set([
  "--show-current", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose",
  "-l", "--list", "-q", "--quiet", "--color", "--no-color", "--abbrev", "--no-abbrev",
  "--contains", "--no-contains", "--merged", "--no-merged", "--points-at",
]);
const FIND_UNSAFE_FLAGS = new Set([
  "-exec", "-execdir", "-ok", "-okdir", "-delete", "-fls", "-fprint", "-fprint0", "-fprintf",
]);
const ALWAYS_MUTATING_CMDS = new Set([
  // POSIX file / directory / archive mutation commands
  "rm", "rmdir", "mv", "cp", "mkdir", "touch", "chmod", "chown", "chgrp",
  "ln", "install", "dd", "truncate", "patch", "rsync", "scp", "tee",
  "unzip", "unrar", "7z", "7za", "gunzip", "bunzip2", "unxz", "mktemp", "shred", "unlink",
  // Windows / PowerShell mutation cmdlets & commands
  "remove-item", "ri", "del", "erase", "rd", "move-item", "mi", "copy-item", "cpi",
  "new-item", "ni", "set-content", "sc", "add-content", "ac", "out-file",
  "clear-content", "clc", "rename-item", "rni", "expand-archive", "compress-archive",
  "xcopy",
]);
const BUILD_TOOL_CMDS = new Set([
  "make", "cmake", "ninja", "mvn", "gradle", "gradlew", "./gradlew", "bazel", "msbuild",
]);
const NODE_PKG_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const NODE_PKG_READONLY_SUBS = new Set([
  "root", "ls", "list", "view", "info", "show", "outdated", "why", "search",
  "whoami", "help", "version", "explain", "licenses", "audit",
]);
const PY_PKG_MANAGERS = new Set(["pip", "pip3", "uv"]);
const PY_PKG_READONLY_SUBS = new Set(["list", "show", "freeze", "check", "search", "help", "version"]);
const CARGO_READONLY_SUBS = new Set(["metadata", "tree", "pkgid", "help", "version", "search", "locate-project"]);
const GO_READONLY_SUBS = new Set(["version", "env", "list", "doc", "help"]);
const SHELL_CONTROL_PREFIXES = new Set(["do", "then", "else", "elif", "!", "if", "while", "until", "{"]);
const VERSION_OR_HELP_FLAGS = new Set(["--version", "-v", "-V", "version", "--help", "-h"]);

function isNullSink(target: string | undefined): boolean {
  if (!target) return false;
  const t = target.toLowerCase();
  return t === "/dev/null" || t === "$null" || t === "nul";
}

function isSimpleFlagOnly(args: string[]): boolean {
  return args.length === 0 || args.every((a) => VERSION_OR_HELP_FLAGS.has(a));
}

/**
 * Robocopy is read-only ONLY when `/L` (list-only dry run) is present AND no log-writing switch
 * (`/LOG:`, `/LOG+:`, `/UNILOG:`, `/UNILOG+:`) or `/SAVE:` job-file switch is passed.
 * (Output redirections such as `> out.txt` are already rejected by `parseShellSegmentsForWriteCheck`.)
 */
export function isMutatingRobocopy(args: string[]): boolean {
  let listOnly = false;
  for (const raw of args) {
    const lower = raw.toLowerCase();
    if (lower === "/l") {
      listOnly = true;
      continue;
    }
    if (/^\/(?:uni)?log\+?(?::|$)/.test(lower) || /^\/save(?::|$)/.test(lower)) {
      return true;
    }
  }
  return !listOnly;
}

/**
 * Quote-aware splitter that splits a shell command into pipeline/list/subshell segments while
 * detecting non-null output redirections (returns null when a mutating redirect is found).
 * Supports shell control flow (`for`/`while`/`if`), subshells, and `$(...)` command substitutions
 * by splitting their inner commands into segments so mutating commands inside them are still caught.
 * When `opts.windows` is true, PowerShell backtick escapes (`` `t ``, `` `n ``, `` `" ``, line continuations)
 * inside and outside double quotes are treated as escape characters rather than POSIX command substitution.
 */
export function parseShellSegmentsForWriteCheck(command: string, opts?: { windows?: boolean }): string[][] | null {
  const s = command.trim();
  if (!s) return [];
  const windows = !!opts?.windows;
  const segments: string[][] = [];
  let tokens: string[] = [];
  let buf = "";
  let inToken = false;
  let quote: "" | "'" | '"' = "";
  const flushToken = () => {
    if (inToken) {
      tokens.push(buf);
      buf = "";
      inToken = false;
    }
  };
  const flushSegment = () => {
    flushToken();
    if (tokens.length) {
      segments.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = "";
      else buf += ch;
      continue;
    }
    if (quote === '"') {
      if (windows) {
        if (ch === "`" && i + 1 < s.length) {
          buf += s[++i];
          continue;
        }
      } else if (ch === "\\" && i + 1 < s.length) {
        buf += s[++i];
        continue;
      }
      // Inspect $(...) inside double quotes as nested commands so `echo "$(rm -rf x)"` is caught.
      if (ch === "$" && s[i + 1] === "(") {
        let depth = 1;
        let j = i + 2;
        let innerQ: "" | "'" | '"' = "";
        while (j < s.length && depth > 0) {
          const c = s[j];
          if (innerQ === "'") {
            if (c === "'") innerQ = "";
          } else if (innerQ === '"') {
            if ((windows ? c === "`" : c === "\\") && j + 1 < s.length) { j += 2; continue; }
            if (c === '"') innerQ = "";
          } else {
            if ((windows ? c === "`" : c === "\\") && j + 1 < s.length) { j += 2; continue; }
            if (c === "'" || c === '"') innerQ = c;
            else if (c === "(") depth++;
            else if (c === ")") depth--;
          }
          j++;
        }
        if (depth === 0) {
          const inner = s.slice(i + 2, j - 1);
          const nested = parseShellSegmentsForWriteCheck(inner, opts);
          if (!nested) return null;
          segments.push(...nested);
          i = j - 1;
          continue;
        }
      }
      if (!windows && ch === "`") {
        const end = s.indexOf("`", i + 1);
        if (end > i) {
          const nested = parseShellSegmentsForWriteCheck(s.slice(i + 1, end), opts);
          if (!nested) return null;
          segments.push(...nested);
          i = end;
          continue;
        }
      }
      if (ch === '"') { quote = ""; continue; }
      buf += ch;
      continue;
    }

    // Outside quotes
    if (windows) {
      if (ch === "`" && i + 1 < s.length) {
        // PowerShell line continuation joins the next line into the same command segment.
        if (s[i + 1] === "\r" && s[i + 2] === "\n") {
          flushToken();
          i += 2;
          continue;
        }
        if (s[i + 1] === "\n") {
          flushToken();
          i += 1;
          continue;
        }
        inToken = true;
        buf += s[++i];
        continue;
      }
    } else if (ch === "\\" && i + 1 < s.length) {
      inToken = true;
      buf += s[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (!windows && ch === "`") {
      const end = s.indexOf("`", i + 1);
      if (end > i) {
        const nested = parseShellSegmentsForWriteCheck(s.slice(i + 1, end), opts);
        if (!nested) return null;
        segments.push(...nested);
        i = end;
        continue;
      }
    }
    if (ch === "$" && s[i + 1] === "(") {
      flushSegment();
      i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      flushSegment();
      continue;
    }

    // Output redirections: allow harmless redirects to /dev/null / $null / NUL and fd dups (2>&1, 1>&2).
    if ((ch === "1" || ch === "2" || ch === "&") && !inToken && s[i + 1] === ">") {
      const rest = s.slice(i);
      const safeRedir = /^(?:[12&]>>?\|?[ \t]*(?:\/dev\/null|\$null|nul)|2>&1|1>&2)(?=$|[\s;|&)\r\n])/i.exec(rest);
      if (safeRedir) {
        i += safeRedir[0].length - 1;
        continue;
      }
      return null;
    }
    if (ch === ">") {
      const rest = s.slice(i);
      const safeRedir = /^>>?\|?[ \t]*(?:\/dev\/null|\$null|nul)(?=$|[\s;|&)\r\n])/i.exec(rest);
      if (safeRedir) {
        i += safeRedir[0].length - 1;
        continue;
      }
      return null;
    }

    if (ch === "\r" || ch === "\n" || ch === ";") {
      flushSegment();
      continue;
    }
    if (ch === "|") {
      if (s[i + 1] === "|") i++;
      flushSegment();
      continue;
    }
    if (ch === "&") {
      if (s[i + 1] === "&") i++;
      flushSegment();
      continue;
    }
    if (ch === " " || ch === "\t") {
      flushToken();
      continue;
    }
    inToken = true;
    buf += ch;
  }
  flushSegment();
  return segments;
}

function isGitExecutable(token: string): boolean {
  const base = token.toLowerCase().replace(/^.*[/\\]/, "");
  return base === "git" || base === "git.exe";
}

function isReadOnlyGitSegment(args: string[]): boolean {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (VERSION_OR_HELP_FLAGS.has(a)) return args.length === 1;
    if (a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree") { i += 2; continue; }
    if ((a.startsWith("-C") && a.length > 2) || (a.startsWith("-c") && a.length > 2) ||
      a.startsWith("--git-dir=") || a.startsWith("--work-tree=")) { i++; continue; }
    if (a === "--no-pager" || a === "-P" || a === "--no-optional-locks" || a === "--bare") { i++; continue; }
    if (a.startsWith("-")) return false;
    break;
  }
  const sub = args[i];
  if (!sub) return false;
  const rest = args.slice(i + 1);
  if (GIT_ALWAYS_READONLY.has(sub)) {
    if (sub === "diff" && rest.some((a) => a === "--output" || a.startsWith("--output="))) return false;
    return true;
  }
  if (sub === "branch") {
    return rest.every((a) =>
      GIT_BRANCH_READONLY_FLAGS.has(a) ||
      /^--(?:sort|format|contains|no-contains|merged|no-merged|points-at|abbrev)=/.test(a),
    );
  }
  if (sub === "remote") {
    if (rest.length === 0) return true;
    if (rest.every((a) => a === "-v" || a === "--verbose")) return true;
    return rest[0] === "show" || rest[0] === "get-url";
  }
  if (sub === "worktree") return rest[0] === "list";
  if (sub === "tag") {
    if (rest.length === 0) return true;
    if (rest.some((a) => ["-d", "--delete", "-f", "--force", "-a", "--annotate", "-s", "--sign", "-u", "-m", "--message"].includes(a))) return false;
    return rest[0] === "-l" || rest[0] === "--list" || rest[0].startsWith("-n");
  }
  if (sub === "stash") return rest[0] === "list" || rest[0] === "show";
  if (sub === "config") {
    const hasReadFlag = rest.some((a) => ["--get", "--get-all", "--list", "-l", "--show-origin", "--show-scope"].includes(a));
    const hasWriteFlag = rest.some((a) => ["--add", "--unset", "--unset-all", "--replace-all", "--rename-section", "--remove-section", "-e", "--edit"].includes(a));
    if (!hasReadFlag || hasWriteFlag) return false;
    if (rest.includes("--list") || rest.includes("-l")) return true;
    const positionals = rest.filter((a) => !a.startsWith("-"));
    return positionals.length === 1;
  }
  return false;
}

function stripCommandPrefixes(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const raw = tokens[i];
    const lower = raw.toLowerCase();
    if (SHELL_CONTROL_PREFIXES.has(lower)) { i++; continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) { i++; continue; }
    if (lower === "nohup" || lower === "time") { i++; continue; }
    if (lower === "command") {
      i++;
      while (i < tokens.length && /^-[pvV]+$/.test(tokens[i])) i++;
      continue;
    }
    if (lower === "env") {
      i++;
      while (i < tokens.length && (tokens[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]))) i++;
      continue;
    }
    if (lower === "sudo") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        const flag = tokens[i++];
        if (["-u", "-g", "-C", "-h", "-p", "-r", "-t"].includes(flag) && i < tokens.length) i++;
      }
      continue;
    }
    if (lower === "timeout") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        const flag = tokens[i++];
        if (["-k", "-s", "--kill-after", "--signal"].includes(flag) && i < tokens.length) i++;
      }
      if (i < tokens.length) i++; // duration argument
      continue;
    }
    if (lower === "nice") {
      i++;
      if (i < tokens.length && tokens[i] === "-n") i += 2;
      else if (i < tokens.length && /^-\d+$/.test(tokens[i])) i++;
      continue;
    }
    if (lower === "exec") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        const flag = tokens[i++];
        if (flag === "--") break;
        if (flag === "-a" && i < tokens.length) i++;
      }
      continue;
    }
    if (lower === "stdbuf") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        const flag = tokens[i++];
        if (["-i", "-o", "-e"].includes(flag) && i < tokens.length) i++;
      }
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

/** Only literal configuration queries. In particular, never accept an arbitrary config subcommand. */
export function isPackageConfigQuery(cmd: string, args: string[]): boolean {
  const pip = cmd === "pip" || cmd === "pip3";
  if ((!pip && !["npm", "pnpm", "yarn"].includes(cmd)) || args[0] !== "config") return false;
  if (args[1] === "get") return args.length === 3 && /^[a-zA-Z0-9_][.a-zA-Z0-9_-]*$/.test(args[2]);
  return args.length === 2 && (args[1] === "list" || (pip ? args[1] === "debug" : args[1] === "ls"));
}

function isMutatingSegment(rawTokens: string[]): boolean {
  const tokens = stripCommandPrefixes(rawTokens);
  if (!tokens.length) return false;
  const cmd = tokens[0].toLowerCase().replace(/^.*[/\\]/, "");
  const args = tokens.slice(1);

  if (ALWAYS_MUTATING_CMDS.has(cmd)) return true;
  if (cmd === "robocopy" || cmd === "robocopy.exe") return isMutatingRobocopy(args);

  if (cmd === "xargs") {
    let i = 0;
    while (i < args.length && args[i].startsWith("-")) {
      const flag = args[i++];
      if (["-I", "-L", "-n", "-P", "-d", "-s", "-a", "-E"].includes(flag) && i < args.length) i++;
    }
    return i < args.length ? isMutatingSegment(args.slice(i)) : false;
  }

  if (cmd === "sed") {
    return args.some((a) => a === "-i" || a === "--in-place" || a.startsWith("--in-place=") || /^-i.+/.test(a) || /^-[a-zA-Z]*i[a-zA-Z]*$/.test(a));
  }
  if (cmd === "perl") {
    return args.some((a) => a === "-i" || /^-i.+/.test(a) || /^-[a-zA-Z]*i[a-zA-Z]*$/.test(a));
  }
  if (cmd === "find") {
    return args.some((a) => FIND_UNSAFE_FLAGS.has(a));
  }
  if (cmd === "sort") {
    return args.some((a) => a === "-o" || (a.startsWith("-o") && a.length > 2) || a === "--output" || a.startsWith("--output="));
  }
  if (cmd === "rg" || cmd === "grep" || cmd === "egrep" || cmd === "fgrep" || cmd === "ag") {
    return args.some((a) => a === "--pre" || a.startsWith("--pre=") || a === "--pre-glob" || a.startsWith("--pre-glob="));
  }
  if (cmd === "tar") {
    if (isSimpleFlagOnly(args)) return false;
    const isListOnly = args.some((a) => a === "-t" || a === "--list" || (/^-?[a-zA-Z]+$/.test(a) && a.includes("t") && !/[xcru]/.test(a)));
    return !isListOnly;
  }
  if (cmd === "curl") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "-O" || a === "--remote-name" || a === "--remote-name-all" || a === "-T" || a === "--upload-file" || a.startsWith("--upload-file=")) return true;
      if (a === "-o" || a === "--output") {
        const target = args[i + 1];
        if (target !== "-" && !isNullSink(target)) return true;
        i++;
      } else if (a.startsWith("--output=")) {
        const target = a.slice("--output=".length);
        if (target !== "-" && !isNullSink(target)) return true;
      } else if (a.startsWith("-o") && a.length > 2) {
        const target = a.slice(2);
        if (target !== "-" && !isNullSink(target)) return true;
      }
    }
    return false;
  }
  if (cmd === "wget") {
    if (isSimpleFlagOnly(args) || args.includes("--spider")) return false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "-O" || a === "--output-document") {
        const target = args[i + 1];
        if (target === "-" || isNullSink(target)) return false;
      } else if (a.startsWith("--output-document=")) {
        const target = a.slice("--output-document=".length);
        if (target === "-" || isNullSink(target)) return false;
      } else if (/^-[a-zA-Z]*O-$/.test(a)) {
        return false;
      }
    }
    return true;
  }

  if (cmd === "git" || cmd === "git.exe") return !isReadOnlyGitSegment(args);

  if (NODE_PKG_MANAGERS.has(cmd)) {
    if (isSimpleFlagOnly(args)) return false;
    const sub = args.find((a) => !a.startsWith("-"))?.toLowerCase();
    if (!sub) return false;
    if (NODE_PKG_READONLY_SUBS.has(sub)) return false;
    if (sub === "config") {
      const sub2 = args.filter((a) => !a.startsWith("-"))[1]?.toLowerCase();
      return !(sub2 === "get" || sub2 === "list" || sub2 === "ls");
    }
    return true;
  }
  if (PY_PKG_MANAGERS.has(cmd)) {
    if (isPackageConfigQuery(cmd, args)) return false;
    if (isSimpleFlagOnly(args)) return false;
    const sub = args.find((a) => !a.startsWith("-"))?.toLowerCase();
    if (!sub) return false;
    if (cmd === "uv" && sub === "pip") {
      const sub2 = args.filter((a) => !a.startsWith("-"))[1]?.toLowerCase();
      return !(sub2 && PY_PKG_READONLY_SUBS.has(sub2));
    }
    return !PY_PKG_READONLY_SUBS.has(sub);
  }
  if (cmd === "cargo") {
    if (isSimpleFlagOnly(args)) return false;
    const sub = args.find((a) => !a.startsWith("-"))?.toLowerCase();
    return !(sub && CARGO_READONLY_SUBS.has(sub));
  }
  if (cmd === "go") {
    if (isSimpleFlagOnly(args)) return false;
    const sub = args.find((a) => !a.startsWith("-"))?.toLowerCase();
    return !(sub && GO_READONLY_SUBS.has(sub));
  }
  if (cmd === "dotnet") {
    if (isSimpleFlagOnly(args) || args.every((a) => a === "--info" || a.startsWith("--list-"))) return false;
    return true;
  }
  if (BUILD_TOOL_CMDS.has(cmd)) {
    return !isSimpleFlagOnly(args);
  }

  return false;
}

// Loose write-blacklist check: returns true (no workspace lock needed) unless the command
// contains an explicit output redirection or known file-mutating / git-write / build command.
export function isReadOnlyShellProbe(command: string, opts?: { windows?: boolean }): boolean {
  const segments = parseShellSegmentsForWriteCheck(command, opts);
  if (!segments) return false;
  return !segments.some((seg) => isMutatingSegment(seg));
}

export function assertShellCommand(command: string) {
  assert(!desktopAutomation.test(command), SHELL_POLICY_ERROR);
}

export type GitGuardKind =
  | "force_push"
  | "delete_remote_ref"
  | "force_branch_delete"
  | "force_branch_reset"
  | "destructive_reset"
  | "reverse_integration_merge"
  | "branch_divergence_conflict";

export interface GitGuardHit {
  kind: GitGuardKind;
  fingerprint: string;
  targetRef: string;
  dir?: string;
  segment: string;
  summary: string;
  safeAlternative: string;
}

type InspectToken =
  | { kind: "segment"; tokens: string[] }
  | { kind: "scope_push" }
  | { kind: "scope_pop" };

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace",
  "--super-prefix", "--config-env", "--attr-source",
]);

const POSIX_SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);
const POWERSHELL_NAMES = new Set(["pwsh", "powershell"]);
const CMD_NAMES = new Set(["cmd"]);
const CD_COMMAND_NAMES = new Set(["cd", "pushd", "set-location", "sl", "chdir"]);

function normalizeDirPath(dir: string | undefined, windows: boolean): string | undefined {
  if (!dir) return undefined;
  let norm = dir.trim().replaceAll("\\", "/");
  if (!norm) return undefined;
  if (norm.length > 1) {
    // Keep "/" or "C:/" intact while stripping trailing slashes on normal directories.
    if (!/^[a-zA-Z]:\/$/.test(norm)) norm = norm.replace(/\/+$/, "");
  }
  if (windows && /^[A-Z]:/.test(norm)) {
    norm = norm[0].toLowerCase() + norm.slice(1);
  }
  return norm || undefined;
}

function isAbsoluteDirPath(dir: string): boolean {
  return dir.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(dir) || /^\\\\[^\\]+\\[^\\]+/.test(dir) || /^\/\/[^/]+\/[^/]+/.test(dir);
}

function resolveDirStep(base: string | undefined, target: string, windows: boolean): string | undefined {
  const clean = target.trim();
  if (!clean || clean === "-") return base;
  if (isAbsoluteDirPath(clean)) return normalizeDirPath(clean, windows);
  if (!base) return normalizeDirPath(clean, windows);
  const parts = (base.replace(/\/+$/, "") + "/" + clean.replaceAll("\\", "/")).split("/");
  const out: string[] = [];
  const rootPrefix = base.startsWith("/") ? "/" : "";
  for (let idx = 0; idx < parts.length; idx++) {
    const part = parts[idx];
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length > (rootPrefix ? 0 : 1)) out.pop();
      continue;
    }
    out.push(part);
  }
  const joined = out.length === 1 && /^[a-zA-Z]:$/.test(out[0])
    ? out[0] + "/"
    : rootPrefix + out.join("/");
  return normalizeDirPath(joined || rootPrefix || base, windows);
}

function consumeRedirectTarget(
  s: string,
  start: number,
  windows: boolean,
  onNested: (inner: string) => void,
): number {
  let i = start;
  while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
  let quote: "" | "'" | '"' = "";
  while (i < s.length) {
    const ch = s[i];
    if (quote === "'") {
      if (windows && ch === "'" && s[i + 1] === "'") { i += 2; continue; }
      if (ch === "'") quote = "";
      i++;
      continue;
    }
    if (quote === '"') {
      if ((windows ? ch === "`" : ch === "\\") && i + 1 < s.length) { i += 2; continue; }
      if (ch === "$" && s[i + 1] === "(") {
        const end = findCommandSubEnd(s, i + 2, windows);
        if (end >= 0) {
          onNested(s.slice(i + 2, end));
          i = end + 1;
          continue;
        }
      }
      if (!windows && ch === "`") {
        const end = s.indexOf("`", i + 1);
        if (end > i) {
          onNested(s.slice(i + 1, end));
          i = end + 1;
          continue;
        }
      }
      if (ch === '"') quote = "";
      i++;
      continue;
    }
    if ((windows ? ch === "`" : ch === "\\") && i + 1 < s.length) { i += 2; continue; }
    if (ch === "'" || ch === '"') { quote = ch; i++; continue; }
    if (ch === "$" && s[i + 1] === "(") {
      const end = findCommandSubEnd(s, i + 2, windows);
      if (end >= 0) {
        onNested(s.slice(i + 2, end));
        i = end + 1;
        continue;
      }
    }
    if (!windows && ch === "`") {
      const end = s.indexOf("`", i + 1);
      if (end > i) {
        onNested(s.slice(i + 1, end));
        i = end + 1;
        continue;
      }
    }
    if (/[\s;|&()\r\n<>]/.test(ch)) break;
    i++;
  }
  return i;
}

function findCommandSubEnd(s: string, start: number, windows: boolean): number {
  let depth = 1;
  let j = start;
  let innerQ: "" | "'" | '"' = "";
  while (j < s.length && depth > 0) {
    const c = s[j];
    if (innerQ === "'") {
      if (windows && c === "'" && s[j + 1] === "'") { j += 2; continue; }
      if (c === "'") innerQ = "";
    } else if (innerQ === '"') {
      if ((windows ? c === "`" : c === "\\") && j + 1 < s.length) { j += 2; continue; }
      if (c === '"') innerQ = "";
    } else {
      if ((windows ? c === "`" : c === "\\") && j + 1 < s.length) { j += 2; continue; }
      if (c === "'" || c === '"') innerQ = c;
      else if (c === "(") depth++;
      else if (c === ")") depth--;
    }
    j++;
  }
  return depth === 0 ? j - 1 : -1;
}

/**
 * Quote-aware shell splitter for security/git inspection.
 * Unlike `parseShellSegmentsForWriteCheck`, output redirections never fail-open to null:
 * redirection operators and target filenames are stripped cleanly while preserving every command segment,
 * handling `#` comments, subshell scope markers, `$(...)`/backtick substitutions, and `sh -c`/`bash -c`/`pwsh -c`/`cmd /c`.
 */
function splitShellForInspect(command: string, windows: boolean, depth = 0): InspectToken[] {
  const s = command.trim();
  if (!s) return [];
  const items: InspectToken[] = [];
  let tokens: string[] = [];
  let buf = "";
  let inToken = false;
  let quote: "" | "'" | '"' = "";
  const nestedQueue: string[] = [];

  const flushToken = () => {
    if (inToken) {
      tokens.push(buf);
      buf = "";
      inToken = false;
    }
  };
  const flushNested = () => {
    if (!nestedQueue.length) return;
    const queued = nestedQueue.splice(0);
    if (depth < 2) {
      for (const inner of queued) {
        items.push({ kind: "scope_push" });
        items.push(...splitShellForInspect(inner, windows, depth + 1));
        items.push({ kind: "scope_pop" });
      }
    }
  };
  const flushSegment = () => {
    flushToken();
    if (tokens.length) {
      const seg = tokens;
      tokens = [];
      pushSegmentWithUnwrap(seg);
    }
    flushNested();
  };

  const pushSegmentWithUnwrap = (rawTokens: string[]) => {
    items.push({ kind: "segment", tokens: rawTokens });
    if (depth >= 2) return;
    const stripped = stripCommandPrefixes(rawTokens);
    if (!stripped.length) return;
    const base = stripped[0].toLowerCase().replace(/^.*[/\\]/, "").replace(/\.exe$/, "");
    const args = stripped.slice(1);

    if (base === "xargs") {
      let idx = 0;
      while (idx < args.length && args[idx].startsWith("-")) {
        const flag = args[idx++];
        if (["-I", "-L", "-n", "-P", "-d", "-s", "-a", "-E"].includes(flag) && idx < args.length) idx++;
      }
      if (idx < args.length) pushSegmentWithUnwrap(args.slice(idx));
      return;
    }

    if (base === "eval") {
      const script = args.join(" ").trim();
      if (script) {
        items.push({ kind: "scope_push" });
        items.push(...splitShellForInspect(script, windows, depth + 1));
        items.push({ kind: "scope_pop" });
      }
      return;
    }

    if (POSIX_SHELL_NAMES.has(base)) {
      for (let idx = 0; idx < args.length; idx++) {
        const a = args[idx];
        if (a === "--") break;
        if (a === "-o" || a === "+o") { idx++; continue; }
        if (a === "-c" || (/^-[a-zA-Z]+$/.test(a) && a.includes("c"))) {
          const script = args[idx + 1];
          if (script) {
            items.push({ kind: "scope_push" });
            items.push(...splitShellForInspect(script, false, depth + 1));
            items.push({ kind: "scope_pop" });
          }
          return;
        }
        if (!a.startsWith("-") && !a.startsWith("+")) break;
      }
      return;
    }

    if (POWERSHELL_NAMES.has(base)) {
      for (let idx = 0; idx < args.length; idx++) {
        const lower = args[idx].toLowerCase();
        if (lower === "-c" || lower === "-command" || lower === "/c" || lower === "/command") {
          const restArgs = args.slice(idx + 1);
          const script = restArgs.length === 1 ? restArgs[0] : restArgs.join(" ");
          if (script) {
            items.push({ kind: "scope_push" });
            items.push(...splitShellForInspect(script, true, depth + 1));
            items.push({ kind: "scope_pop" });
          }
          return;
        }
      }
      return;
    }

    if (CMD_NAMES.has(base)) {
      for (let idx = 0; idx < args.length; idx++) {
        const lower = args[idx].toLowerCase();
        if (lower === "/c" || lower === "/k") {
          const restArgs = args.slice(idx + 1);
          const script = restArgs.length === 1 ? restArgs[0] : restArgs.join(" ");
          if (script) {
            items.push({ kind: "scope_push" });
            items.push(...splitShellForInspect(script, true, depth + 1));
            items.push({ kind: "scope_pop" });
          }
          return;
        }
      }
    }
  };

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (windows && ch === "'" && s[i + 1] === "'") {
        buf += "'";
        i++;
        continue;
      }
      if (ch === "'") quote = "";
      else buf += ch;
      continue;
    }
    if (quote === '"') {
      if (windows) {
        if (ch === "`" && i + 1 < s.length) {
          buf += s[++i];
          continue;
        }
      } else if (ch === "\\" && i + 1 < s.length) {
        buf += s[++i];
        continue;
      }
      if (ch === "$" && s[i + 1] === "(") {
        const end = findCommandSubEnd(s, i + 2, windows);
        if (end >= 0) {
          nestedQueue.push(s.slice(i + 2, end));
          i = end;
          continue;
        }
      }
      if (!windows && ch === "`") {
        const end = s.indexOf("`", i + 1);
        if (end > i) {
          nestedQueue.push(s.slice(i + 1, end));
          i = end;
          continue;
        }
      }
      if (ch === '"') { quote = ""; continue; }
      buf += ch;
      continue;
    }

    // Outside quotes
    if (!inToken && ch === "#") {
      flushSegment();
      while (i < s.length && s[i] !== "\n" && s[i] !== "\r") i++;
      continue;
    }
    if (windows && !inToken && ch === "<" && s[i + 1] === "#") {
      const end = s.indexOf("#>", i + 2);
      if (end >= 0) {
        i = end + 1;
        continue;
      }
    }
    if (windows) {
      if (ch === "`" && i + 1 < s.length) {
        if (s[i + 1] === "\r" && s[i + 2] === "\n") { flushToken(); i += 2; continue; }
        if (s[i + 1] === "\n") { flushToken(); i += 1; continue; }
        inToken = true;
        buf += s[++i];
        continue;
      }
    } else if (ch === "\\" && i + 1 < s.length) {
      if (s[i + 1] === "\n") { i++; continue; }
      if (s[i + 1] === "\r" && s[i + 2] === "\n") { i += 2; continue; }
      inToken = true;
      buf += s[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (!windows && ch === "`") {
      const end = s.indexOf("`", i + 1);
      if (end > i) {
        nestedQueue.push(s.slice(i + 1, end));
        i = end;
        continue;
      }
    }
    if (ch === "$" && s[i + 1] === "(") {
      const end = findCommandSubEnd(s, i + 2, windows);
      if (end >= 0) {
        nestedQueue.push(s.slice(i + 2, end));
        i = end;
        continue;
      }
      flushSegment();
      i++;
      continue;
    }
    if (ch === "(") {
      flushSegment();
      items.push({ kind: "scope_push" });
      continue;
    }
    if (ch === ")") {
      flushSegment();
      items.push({ kind: "scope_pop" });
      continue;
    }
    if ((!inToken && ch === "{") || (ch === "}" && !buf.includes("{"))) {
      flushSegment();
      continue;
    }

    // Handle redirections (including `2>&1`, `&>/tmp/log`, `>> /tmp/log`, `1>out`, `< in`) without failing open.
    if (!inToken && ((ch >= "0" && ch <= "9") || ch === "&" || (windows && ch === "*")) && s[i + 1] === ">") {
      const rest = s.slice(i);
      const fdDup = /^[0-9&*]>&[0-9]/.exec(rest);
      if (fdDup) {
        i += fdDup[0].length - 1;
        continue;
      }
      const redirOp = /^[0-9&*]>>?\|?/.exec(rest);
      if (redirOp) {
        const nextIdx = consumeRedirectTarget(s, i + redirOp[0].length, windows, (inner) => nestedQueue.push(inner));
        i = nextIdx - 1;
        continue;
      }
    }
    if (ch === ">") {
      flushToken();
      const rest = s.slice(i);
      const fdDup = /^>&[0-9]/.exec(rest);
      if (fdDup) {
        i += fdDup[0].length - 1;
        continue;
      }
      const redirOp = /^>>?\|?/.exec(rest);
      const nextIdx = consumeRedirectTarget(s, i + (redirOp ? redirOp[0].length : 1), windows, (inner) => nestedQueue.push(inner));
      i = nextIdx - 1;
      continue;
    }
    if (ch === "<") {
      flushToken();
      const rest = s.slice(i);
      const op = /^(?:<<<|<<-?|<&[0-9]|<)/.exec(rest)!;
      if (op[0].startsWith("<&")) {
        i += op[0].length - 1;
        continue;
      }
      const nextIdx = consumeRedirectTarget(s, i + op[0].length, windows, (inner) => nestedQueue.push(inner));
      i = nextIdx - 1;
      continue;
    }

    if (ch === "\r" || ch === "\n" || ch === ";") {
      flushSegment();
      continue;
    }
    if (ch === "|") {
      if (s[i + 1] === "|") i++;
      flushSegment();
      continue;
    }
    if (ch === "&") {
      if (s[i + 1] === "&") i++;
      flushSegment();
      continue;
    }
    if (ch === " " || ch === "\t") {
      flushToken();
      continue;
    }
    inToken = true;
    buf += ch;
  }
  flushSegment();
  return items;
}

function extractCdTarget(tokens: string[]): string | undefined {
  let i = 1;
  while (i < tokens.length) {
    const a = tokens[i];
    const lower = a.toLowerCase();
    if (a === "--") { i++; break; }
    if (lower === "-l" || lower === "-p" || lower === "/d") { i++; continue; }
    if (lower === "-path" || lower === "-literalpath") { i++; return tokens[i]; }
    if (lower.startsWith("-path:") || lower.startsWith("-literalpath:")) return a.slice(a.indexOf(":") + 1);
    if (a.startsWith("-")) { i++; continue; }
    return a;
  }
  return tokens[i];
}

function parseGitInvocation(args: string[], inheritedDir: string | undefined, windows: boolean): {
  sub?: string;
  rest: string[];
  dir?: string;
} {
  let dir = inheritedDir;
  let gitDirFallback: string | undefined;
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === "--") { i++; break; }
    if (a === "-C") {
      if (i + 1 < args.length) dir = resolveDirStep(dir, args[i + 1], windows);
      i += 2;
      continue;
    }
    if (a.startsWith("-C") && a.length > 2) {
      dir = resolveDirStep(dir, a.slice(2), windows);
      i++;
      continue;
    }
    if (a === "--work-tree") {
      if (i + 1 < args.length) dir = resolveDirStep(dir, args[i + 1], windows);
      i += 2;
      continue;
    }
    if (a.startsWith("--work-tree=")) {
      dir = resolveDirStep(dir, a.slice("--work-tree=".length), windows);
      i++;
      continue;
    }
    if (a === "--git-dir") {
      if (i + 1 < args.length) gitDirFallback = resolveDirStep(inheritedDir, args[i + 1].replace(/[\\/]\.git[\\/]?$/, ""), windows);
      i += 2;
      continue;
    }
    if (a.startsWith("--git-dir=")) {
      const raw = a.slice("--git-dir=".length).replace(/[\\/]\.git[\\/]?$/, "");
      gitDirFallback = resolveDirStep(inheritedDir, raw, windows);
      i++;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(a)) {
      i += 2;
      continue;
    }
    if ((a.startsWith("-c") && a.length > 2) ||
      a.startsWith("--namespace=") ||
      a.startsWith("--super-prefix=") ||
      a.startsWith("--config-env=") ||
      a.startsWith("--exec-path=") ||
      a.startsWith("--attr-source=")) {
      i++;
      continue;
    }
    // Never fail-open on unknown leading global `-*` flags: skip and keep scanning for the subcommand.
    if (a.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  const resolvedDir = dir ?? gitDirFallback;
  const sub = args[i]?.toLowerCase();
  const rest = sub ? args.slice(i + 1) : [];
  return { sub, rest, dir: resolvedDir };
}

function stripRefsPrefix(ref: string): string {
  return ref.replace(/^refs\/heads\//, "").replace(/^refs\/tags\//, "tag:");
}

function formatPushTargetRef(remote: string | undefined, refspec: string): string {
  const cleanSpec = refspec.replace(/^\+/, "");
  const colonIdx = cleanSpec.indexOf(":");
  const dst = colonIdx >= 0 ? cleanSpec.slice(colonIdx + 1) : cleanSpec;
  const target = stripRefsPrefix(dst || "HEAD");
  return remote ? `${remote}/${target}` : target;
}

function makeGitGuardHit(
  kind: GitGuardKind,
  targetRef: string,
  dir: string | undefined,
  segmentTokens: string[],
  windows: boolean,
): GitGuardHit {
  const cleanTarget = targetRef.trim() || "HEAD";
  const normDir = normalizeDirPath(dir, windows);
  const fpDir = normDir || ".";
  const rawSeg = segmentTokens.join(" ");
  const segment = rawSeg.length > 240 ? rawSeg.slice(0, 239) + "…" : rawSeg;

  switch (kind) {
    case "force_push":
      return {
        kind,
        fingerprint: `git:${kind}:${fpDir}:${cleanTarget}`,
        targetRef: cleanTarget,
        ...(normDir ? { dir: normDir } : {}),
        segment,
        summary: `强制推送覆盖远端分支 ${cleanTarget}（可能改写远端提交历史）`,
        safeAlternative: "保留原功能分支历史，先 git fetch 核对远端差异后正常快进/常规推送；如需向分叉的共享集成分支合入，请保留原功能分支不动，改在基于最新集成分支的分离 HEAD（git checkout --detach）或临时 worktree（git worktree add --detach）中 cherry-pick 本次提交后正常推送。",
      };
    case "delete_remote_ref":
      return {
        kind,
        fingerprint: `git:${kind}:${fpDir}:${cleanTarget}`,
        targetRef: cleanTarget,
        ...(normDir ? { dir: normDir } : {}),
        segment,
        summary: `删除远端分支或引用 ${cleanTarget}`,
        safeAlternative: "不要直接删除远端分支或标签；如确需清理远端引用，请先通过审批获得用户明确授权。",
      };
    case "force_branch_delete":
      return {
        kind,
        fingerprint: `git:${kind}:${fpDir}:${cleanTarget}`,
        targetRef: cleanTarget,
        ...(normDir ? { dir: normDir } : {}),
        segment,
        summary: `强制删除本地分支 ${cleanTarget}（可能丢失未合入提交）`,
        safeAlternative: "不要使用 -D / -d -f 强制删除可能含未合入提交的本地分支；如确需清理已合入的临时分支请使用安全的 git branch -d，或改用分离 HEAD（--detach）临时 worktree 避免创建待删分支。",
      };
    case "force_branch_reset":
      return {
        kind,
        fingerprint: `git:${kind}:${fpDir}:${cleanTarget}`,
        targetRef: cleanTarget,
        ...(normDir ? { dir: normDir } : {}),
        segment,
        summary: `强制重置或改写已有分支 ${cleanTarget} 的基线指针`,
        safeAlternative: "不要用 checkout -B / switch -C / branch -f / worktree add -B 覆盖或重置已有分支基线；请保留原功能分支在其初始基线上不动，改用 git checkout --detach <目标基线>、git worktree add --detach <临时目录> <目标基线> 或新建独立临时分支（git switch -c <新分支名> <目标基线>）进行集成与 cherry-pick。",
      };
    case "destructive_reset":
      return {
        kind,
        fingerprint: `git:${kind}:${fpDir}:${cleanTarget}`,
        targetRef: cleanTarget,
        ...(normDir ? { dir: normDir } : {}),
        segment,
        summary: `使用 git reset --hard 切换到 ${cleanTarget}（将丢弃本地改动并改写当前分支历史）`,
        safeAlternative: "不要用 git reset --hard 切换到其他提交改写当前分支历史；请保留当前分支历史，改用 git checkout --detach <目标提交> 或新建独立分支/临时 worktree，如仅需中止冲突请使用 git merge --abort / git cherry-pick --abort / git rebase --abort。",
      };
    case "reverse_integration_merge":
      return {
        kind,
        fingerprint: `git:${kind}:${fpDir}:${cleanTarget}`,
        targetRef: cleanTarget,
        ...(normDir ? { dir: normDir } : {}),
        segment,
        summary: `将共享集成/环境分支 ${cleanTarget} 反向合入当前功能分支（会引入他人未发布提交并污染功能分支基线）`,
        safeAlternative: "保持当前功能分支锚定原发版/主干基线不动；如需合入已分叉的共享集成/开发/测试分支，请从目标共享分支最新提交检出分离 HEAD（git checkout --detach <目标分支>）或临时 worktree（git worktree add --detach <临时目录> <目标分支>），仅 cherry-pick 本次任务提交后正常推送，完成后清理临时 worktree。",
      };
    case "branch_divergence_conflict":
      return {
        kind,
        fingerprint: `git:${kind}:${fpDir}:${cleanTarget}`,
        targetRef: cleanTarget,
        ...(normDir ? { dir: normDir } : {}),
        segment,
        summary: `本地分支与远端 ${cleanTarget} 存在非快进历史重建/删除分叉，需先双向核对并确认基准后再操作`,
        safeAlternative: "先做本地与远端双向基线与提交差异核对（含 git cherry 补丁等价检查），将双向对比结论通过 task_ask_user 交由用户确认以哪一侧为准；切勿未经确认就盲目重置本地或把旧分支历史合并/推回远端，对齐前先保留本地只读备份分支/引用。",
      };
  }
}

function inspectGitPush(
  rest: string[],
  dir: string | undefined,
  segmentTokens: string[],
  windows: boolean,
): GitGuardHit[] {
  let isDryRun = false;
  let isForceFlag = false;
  let isMirror = false;
  let isAll = false;
  let isTags = false;
  let isDeleteFlag = false;
  let repoOpt: string | undefined;
  let afterDoubleDash = false;
  const positionals: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (afterDoubleDash) {
      positionals.push(a);
      continue;
    }
    if (a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (a === "--dry-run") { isDryRun = true; continue; }
    if (a === "--force" || a === "--force-with-lease" || a.startsWith("--force-with-lease=") || a === "--force-if-includes") {
      isForceFlag = true;
      continue;
    }
    if (a === "--mirror") {
      isForceFlag = true;
      isMirror = true;
      continue;
    }
    if (a === "--all" || a === "--branches") { isAll = true; continue; }
    if (a === "--tags") { isTags = true; continue; }
    if (a === "--delete") { isDeleteFlag = true; continue; }
    if (a === "--repo") { repoOpt = rest[i + 1]; i++; continue; }
    if (a.startsWith("--repo=")) { repoOpt = a.slice("--repo=".length); continue; }
    if (a === "-o" || a === "--push-option" || a === "--receive-pack" || a === "--exec") {
      i++;
      continue;
    }
    if (a.startsWith("--")) continue;
    if (a.startsWith("-") && a.length > 1) {
      const letters = a.slice(1);
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k];
        if (ch === "o") break; // attached push option value
        if (ch === "n") isDryRun = true;
        else if (ch === "f") isForceFlag = true;
        else if (ch === "d") isDeleteFlag = true;
      }
      continue;
    }
    positionals.push(a);
  }

  if (isDryRun) return [];

  // `git push <repository> [<refspec>...]` — positionals[0] is ALWAYS the repository/URL (e.g. SCP `git@host:org/repo`), never a refspec.
  const remote = positionals.length >= 1 ? positionals[0] : repoOpt;
  const refspecs = positionals.length >= 1 ? positionals.slice(1) : [];

  const hits: GitGuardHit[] = [];

  if (isDeleteFlag) {
    const targets = refspecs.length ? refspecs : ["HEAD"];
    for (const ref of targets) {
      hits.push(makeGitGuardHit("delete_remote_ref", formatPushTargetRef(remote, ref), dir, segmentTokens, windows));
    }
  } else {
    for (const spec of refspecs) {
      const bare = spec.startsWith("+") ? spec.slice(1) : spec;
      if (bare.startsWith(":") && bare.length > 1) {
        hits.push(makeGitGuardHit("delete_remote_ref", formatPushTargetRef(remote, bare.slice(1)), dir, segmentTokens, windows));
      }
    }
  }

  if (isMirror) {
    hits.push(makeGitGuardHit("force_push", `${remote || "default"}/*`, dir, segmentTokens, windows));
    return hits;
  }

  if (isForceFlag) {
    const pushTargets = isDeleteFlag
      ? []
      : refspecs.filter((spec) => {
          const bare = spec.startsWith("+") ? spec.slice(1) : spec;
          return !(bare.startsWith(":") && bare.length > 1);
        });
    if (pushTargets.length) {
      for (const spec of pushTargets) {
        hits.push(makeGitGuardHit("force_push", formatPushTargetRef(remote, spec), dir, segmentTokens, windows));
      }
    } else if (!isDeleteFlag) {
      const wildcard = isAll ? "*" : isTags ? "tags/*" : "HEAD";
      hits.push(makeGitGuardHit("force_push", `${remote || "default"}/${wildcard}`, dir, segmentTokens, windows));
    }
  } else if (!isDeleteFlag) {
    for (const spec of refspecs) {
      if (spec.startsWith("+") && spec.length > 1 && !spec.startsWith("+:")) {
        hits.push(makeGitGuardHit("force_push", formatPushTargetRef(remote, spec), dir, segmentTokens, windows));
      }
    }
  }

  return hits;
}

function inspectGitBranch(
  rest: string[],
  dir: string | undefined,
  segmentTokens: string[],
  windows: boolean,
): GitGuardHit[] {
  let hasForceDelete = false;
  let hasDelete = false;
  let hasForce = false;
  let hasMove = false;
  let hasForceMove = false;
  let hasCopy = false;
  let hasForceCopy = false;
  let afterDoubleDash = false;
  const positionals: string[] = [];

  const VALUE_FLAGS = new Set([
    "--sort", "--format", "--contains", "--no-contains", "--merged", "--no-merged",
    "--points-at", "--abbrev", "--column", "--color", "-u", "--set-upstream-to",
  ]);

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (afterDoubleDash) {
      positionals.push(a);
      continue;
    }
    if (a === "--") { afterDoubleDash = true; continue; }
    if (a === "--delete") { hasDelete = true; continue; }
    if (a === "--force") { hasForce = true; continue; }
    if (a === "--move") { hasMove = true; continue; }
    if (a === "--copy") { hasCopy = true; continue; }
    if (VALUE_FLAGS.has(a)) { i++; continue; }
    if (a.startsWith("--")) continue;
    if (a.startsWith("-") && a.length > 1) {
      const letters = a.slice(1);
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k];
        if (ch === "u") {
          if (k === letters.length - 1) i++;
          break;
        }
        if (ch === "D") hasForceDelete = true;
        else if (ch === "d") hasDelete = true;
        else if (ch === "f") hasForce = true;
        else if (ch === "M") hasForceMove = true;
        else if (ch === "m") hasMove = true;
        else if (ch === "C") hasForceCopy = true;
        else if (ch === "c") hasCopy = true;
      }
      continue;
    }
    positionals.push(a);
  }

  if (hasForceDelete || (hasDelete && hasForce)) {
    const targets = positionals.length ? positionals : ["HEAD"];
    return targets.map((b) => makeGitGuardHit("force_branch_delete", stripRefsPrefix(b), dir, segmentTokens, windows));
  }

  if (hasForceMove || (hasMove && hasForce) || hasForceCopy || (hasCopy && hasForce)) {
    const target = positionals.length ? positionals[positionals.length - 1] : "HEAD";
    return [makeGitGuardHit("force_branch_reset", stripRefsPrefix(target), dir, segmentTokens, windows)];
  }

  if (!hasDelete && hasForce) {
    const target = positionals[0] || "HEAD";
    return [makeGitGuardHit("force_branch_reset", stripRefsPrefix(target), dir, segmentTokens, windows)];
  }

  return [];
}

function inspectGitCheckoutOrSwitch(
  sub: "checkout" | "switch",
  rest: string[],
  dir: string | undefined,
  segmentTokens: string[],
  windows: boolean,
): GitGuardHit[] {
  const forceLetter = sub === "checkout" ? "B" : "C";
  const createLetter = sub === "checkout" ? "b" : "c";
  let forceBranch: string | undefined;
  let sawForceCreate = false;

  const VALUE_FLAGS = sub === "checkout"
    ? new Set(["-b", "--orphan", "--conflict", "-U", "--unified", "--inter-hunk-context", "--pathspec-from-file"])
    : new Set(["-c", "--create", "--orphan", "--conflict"]);

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") break;
    if (sub === "switch" && a === "--force-create") {
      sawForceCreate = true;
      forceBranch = rest[i + 1];
      i++;
      continue;
    }
    if (sub === "switch" && a.startsWith("--force-create=")) {
      sawForceCreate = true;
      forceBranch = a.slice("--force-create=".length);
      continue;
    }
    if (VALUE_FLAGS.has(a)) { i++; continue; }
    if (a.startsWith("--")) continue;
    if (a.startsWith("-") && a.length > 1) {
      const letters = a.slice(1);
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k];
        if (ch === forceLetter) {
          sawForceCreate = true;
          const attached = letters.slice(k + 1);
          if (attached) forceBranch = attached;
          else if (i + 1 < rest.length) { forceBranch = rest[i + 1]; i++; }
          break;
        }
        if (ch === createLetter) {
          if (k === letters.length - 1) i++;
          break;
        }
      }
    }
  }

  if (!sawForceCreate) return [];
  return [makeGitGuardHit("force_branch_reset", stripRefsPrefix(forceBranch || "HEAD"), dir, segmentTokens, windows)];
}

function inspectGitWorktree(
  rest: string[],
  dir: string | undefined,
  segmentTokens: string[],
  windows: boolean,
): GitGuardHit[] {
  if (rest[0]?.toLowerCase() !== "add") return [];
  let sawForceBranch = false;
  let forceBranch: string | undefined;
  const subArgs = rest.slice(1);
  for (let i = 0; i < subArgs.length; i++) {
    const a = subArgs[i];
    if (a === "--") break;
    if (a === "-b" || a === "--reason") { i++; continue; }
    if (a.startsWith("--")) continue;
    if (a.startsWith("-") && a.length > 1) {
      const letters = a.slice(1);
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k];
        if (ch === "B") {
          sawForceBranch = true;
          const attached = letters.slice(k + 1);
          if (attached) forceBranch = attached;
          else if (i + 1 < subArgs.length) { forceBranch = subArgs[i + 1]; i++; }
          break;
        }
        if (ch === "b") {
          if (k === letters.length - 1) i++;
          break;
        }
      }
    }
  }
  if (!sawForceBranch) return [];
  return [makeGitGuardHit("force_branch_reset", stripRefsPrefix(forceBranch || "HEAD"), dir, segmentTokens, windows)];
}

function inspectGitUpdateRef(
  rest: string[],
  dir: string | undefined,
  segmentTokens: string[],
  windows: boolean,
): GitGuardHit[] {
  let isDelete = false;
  let isStdin = false;
  let afterDoubleDash = false;
  const positionals: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (afterDoubleDash) { positionals.push(a); continue; }
    if (a === "--") { afterDoubleDash = true; continue; }
    if (a === "-m") { i++; continue; }
    if (a === "--stdin") { isStdin = true; continue; }
    if (a.startsWith("--")) continue;
    if (a.startsWith("-") && a.length > 1) {
      if (a.slice(1).includes("d")) isDelete = true;
      continue;
    }
    positionals.push(a);
  }

  if (isStdin) {
    return [makeGitGuardHit("force_branch_reset", "stdin", dir, segmentTokens, windows)];
  }
  const ref = positionals[0];
  if (!ref) return [];
  if (ref === "HEAD" || ref.startsWith("refs/heads/") || ref.startsWith("refs/remotes/")) {
    const kind: GitGuardKind = isDelete ? "force_branch_delete" : "force_branch_reset";
    return [makeGitGuardHit(kind, stripRefsPrefix(ref), dir, segmentTokens, windows)];
  }
  return [];
}

function inspectGitReset(
  rest: string[],
  dir: string | undefined,
  segmentTokens: string[],
  windows: boolean,
): GitGuardHit[] {
  let isHard = false;
  const positionalsBeforeDash: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") break;
    if (a === "--hard") { isHard = true; continue; }
    if (a === "--pathspec-from-file") { i++; continue; }
    if (a.startsWith("-")) continue;
    positionalsBeforeDash.push(a);
  }
  if (!isHard) return [];
  const target = positionalsBeforeDash[0];
  // `git reset --hard`, `git reset --hard HEAD`, and `git reset --hard ORIG_HEAD` do not switch/rewrite to another commit.
  if (!target || target === "HEAD" || target === "ORIG_HEAD") return [];
  return [makeGitGuardHit("destructive_reset", target, dir, segmentTokens, windows)];
}

/**
 * Deterministically inspects a shell command for destructive or history-rewriting Git operations
 * across all segments (handling quotes, redirections, comments, subshells, `bash -c`/`pwsh -c`/`cmd /c`,
 * combined short flags, SCP URLs, `--dry-run`, and per-segment `-C`/`cd` directory resolution).
 * Returns ALL unique dangerous hits so compound commands cannot piggyback an unapproved op onto an approved one.
 */
export function inspectDangerousGitCommand(
  command: string,
  opts?: { windows?: boolean; defaultDir?: string },
): GitGuardHit[] {
  const windows = !!opts?.windows;
  const items = splitShellForInspect(command, windows);
  const hits: GitGuardHit[] = [];
  const seenFingerprints = new Set<string>();
  const dirStack: (string | undefined)[] = [];
  let currentDir = normalizeDirPath(opts?.defaultDir, windows);

  const record = (hit: GitGuardHit) => {
    if (seenFingerprints.has(hit.fingerprint)) return;
    seenFingerprints.add(hit.fingerprint);
    hits.push(hit);
  };

  for (const item of items) {
    if (item.kind === "scope_push") {
      dirStack.push(currentDir);
      continue;
    }
    if (item.kind === "scope_pop") {
      if (dirStack.length) currentDir = dirStack.pop();
      continue;
    }

    const stripped = stripCommandPrefixes(item.tokens);
    if (!stripped.length) continue;

    const cmdBase = stripped[0].toLowerCase().replace(/^.*[/\\]/, "");
    if (CD_COMMAND_NAMES.has(cmdBase)) {
      const target = extractCdTarget(stripped);
      if (target) currentDir = resolveDirStep(currentDir, target, windows);
      continue;
    }

    if (!isGitExecutable(stripped[0])) continue;
    const { sub, rest, dir } = parseGitInvocation(stripped.slice(1), currentDir, windows);
    if (!sub) continue;

    let segHits: GitGuardHit[] = [];
    if (sub === "push") segHits = inspectGitPush(rest, dir, stripped, windows);
    else if (sub === "branch") segHits = inspectGitBranch(rest, dir, stripped, windows);
    else if (sub === "checkout" || sub === "switch") segHits = inspectGitCheckoutOrSwitch(sub, rest, dir, stripped, windows);
    else if (sub === "worktree") segHits = inspectGitWorktree(rest, dir, stripped, windows);
    else if (sub === "update-ref") segHits = inspectGitUpdateRef(rest, dir, stripped, windows);
    else if (sub === "reset") segHits = inspectGitReset(rest, dir, stripped, windows);

    for (const h of segHits) record(h);
  }

  return hits;
}

export type GitSyncOpKind =
  | "merge"
  | "pull"
  | "rebase"
  | "cherry-pick"
  | "push"
  | "commit"
  | "branch_create"
  | "fetch";

export interface GitSyncOp {
  op: GitSyncOpKind;
  dir?: string;
  remote?: string;
  refs: string[];
  newBranch?: string;
  baseRef?: string;
  detached?: boolean;
  segment: string;
}

function collectPositionals(
  rest: string[],
  valueFlags: ReadonlySet<string>,
  shortValueLetters = "",
): string[] {
  const out: string[] = [];
  let afterDash = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (afterDash) {
      out.push(a);
      continue;
    }
    if (a === "--") {
      afterDash = true;
      continue;
    }
    if (valueFlags.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("--")) continue;
    if (a.startsWith("-") && a.length > 1) {
      const letters = a.slice(1);
      for (let k = 0; k < letters.length; k++) {
        if (shortValueLetters.includes(letters[k])) {
          if (k === letters.length - 1) i++;
          break;
        }
      }
      continue;
    }
    out.push(a);
  }
  return out;
}

function parseGitBranchCreateOp(
  sub: "checkout" | "switch" | "worktree",
  rest: string[],
  dir: string | undefined,
  segment: string,
): GitSyncOp | undefined {
  if (sub === "worktree") {
    if (rest[0]?.toLowerCase() !== "add") return undefined;
    const subArgs = rest.slice(1);
    let newBranch: string | undefined;
    let detached = false;
    const positionals: string[] = [];
    let afterDash = false;
    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i];
      if (afterDash) { positionals.push(a); continue; }
      if (a === "--") { afterDash = true; continue; }
      if (a === "--detach" || a === "-d") { detached = true; continue; }
      if (a === "--reason" || a === "--orphan") { i++; continue; }
      if (a === "-b" || a === "-B") { newBranch = subArgs[i + 1]; i++; continue; }
      if (a.startsWith("--")) continue;
      if (a.startsWith("-") && a.length > 1) {
        const letters = a.slice(1);
        for (let k = 0; k < letters.length; k++) {
          const ch = letters[k];
          if (ch === "d") detached = true;
          else if (ch === "b" || ch === "B") {
            const attached = letters.slice(k + 1);
            if (attached) newBranch = attached;
            else if (i + 1 < subArgs.length) { newBranch = subArgs[i + 1]; i++; }
            break;
          }
        }
        continue;
      }
      positionals.push(a);
    }
    // `git worktree add <path> [<commit-ish>]`
    const baseRef = positionals[1];
    if (!newBranch && !baseRef) return undefined;
    return { op: "branch_create", dir, refs: baseRef ? [baseRef] : [], newBranch, baseRef, detached, segment };
  }

  const createLetter = sub === "checkout" ? "b" : "c";
  let newBranch: string | undefined;
  let detached = false;
  const positionals: string[] = [];
  const valueFlags = sub === "checkout"
    ? new Set(["--orphan", "--conflict", "-U", "--unified", "--inter-hunk-context", "--pathspec-from-file"])
    : new Set(["--orphan", "--conflict"]);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") break;
    if (a === "--detach" || (sub === "switch" && a === "-d")) { detached = true; continue; }
    if (sub === "switch" && a === "--create") { newBranch = rest[i + 1]; i++; continue; }
    if (sub === "switch" && a.startsWith("--create=")) { newBranch = a.slice("--create=".length); continue; }
    if (valueFlags.has(a)) { i++; continue; }
    if (a.startsWith("--")) continue;
    if (a.startsWith("-") && a.length > 1) {
      const letters = a.slice(1);
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k];
        if (sub === "switch" && ch === "d") detached = true;
        if (ch === createLetter) {
          const attached = letters.slice(k + 1);
          if (attached) newBranch = attached;
          else if (i + 1 < rest.length) { newBranch = rest[i + 1]; i++; }
          break;
        }
      }
      continue;
    }
    positionals.push(a);
  }
  if (!newBranch && !detached) return undefined;
  const baseRef = positionals[0];
  return { op: "branch_create", dir, refs: baseRef ? [baseRef] : [], newBranch, baseRef, detached, segment };
}

/**
 * Extracts structured Git sync/mutation operations from a shell command using the same
 * quote/redirect/wrapper-safe splitter and per-segment directory tracker as `inspectDangerousGitCommand`.
 * Used by the runtime Git sync & divergence preflight guard.
 */
export function inspectGitSyncOperations(
  command: string,
  opts?: { windows?: boolean; defaultDir?: string },
): GitSyncOp[] {
  const windows = !!opts?.windows;
  const items = splitShellForInspect(command, windows);
  const ops: GitSyncOp[] = [];
  const dirStack: (string | undefined)[] = [];
  let currentDir = normalizeDirPath(opts?.defaultDir, windows);

  for (const item of items) {
    if (item.kind === "scope_push") {
      dirStack.push(currentDir);
      continue;
    }
    if (item.kind === "scope_pop") {
      if (dirStack.length) currentDir = dirStack.pop();
      continue;
    }
    const stripped = stripCommandPrefixes(item.tokens);
    if (!stripped.length) continue;

    const cmdBase = stripped[0].toLowerCase().replace(/^.*[/\\]/, "");
    if (CD_COMMAND_NAMES.has(cmdBase)) {
      const target = extractCdTarget(stripped);
      if (target) currentDir = resolveDirStep(currentDir, target, windows);
      continue;
    }

    if (!isGitExecutable(stripped[0])) continue;
    const { sub, rest, dir } = parseGitInvocation(stripped.slice(1), currentDir, windows);
    if (!sub) continue;

    const rawSeg = stripped.join(" ");
    const segment = rawSeg.length > 240 ? rawSeg.slice(0, 239) + "…" : rawSeg;

    if (sub === "merge") {
      if (rest.some((a) => a === "--abort" || a === "--continue" || a === "--quit" || a === "--skip")) continue;
      const refs = collectPositionals(
        rest,
        new Set(["-s", "--strategy", "-X", "--strategy-option", "-m", "-F", "--file", "-S", "--gpg-sign", "--cleanup", "--into-name"]),
        "sXmF",
      );
      ops.push({ op: "merge", dir, refs, segment });
    } else if (sub === "pull") {
      const positionals = collectPositionals(
        rest,
        new Set(["-s", "--strategy", "-X", "--strategy-option", "--depth", "--deepen", "--shallow-since", "--shallow-exclude", "--negotiation-tip", "-o", "--server-option", "--upload-pack", "--cleanup", "--jobs", "-j"]),
        "sXoj",
      );
      const remote = positionals[0];
      const refs = positionals.slice(1);
      ops.push({ op: "pull", dir, remote, refs, segment });
    } else if (sub === "rebase") {
      if (rest.some((a) => a === "--abort" || a === "--continue" || a === "--skip" || a === "--quit" || a === "--edit-todo" || a === "--show-current-patch")) continue;
      const refs = collectPositionals(
        rest,
        new Set(["--onto", "-s", "--strategy", "-X", "--strategy-option", "-C", "--whitespace", "-x", "--exec", "-S", "--gpg-sign", "--empty"]),
        "sXCx",
      );
      ops.push({ op: "rebase", dir, refs, segment });
    } else if (sub === "cherry-pick") {
      if (rest.some((a) => a === "--abort" || a === "--continue" || a === "--skip" || a === "--quit")) continue;
      const refs = collectPositionals(
        rest,
        new Set(["-m", "--mainline", "-s", "--strategy", "-X", "--strategy-option", "--cleanup", "-S", "--gpg-sign", "--empty"]),
        "msX",
      );
      ops.push({ op: "cherry-pick", dir, refs, segment });
    } else if (sub === "push") {
      let isDryRun = false;
      let isDelete = false;
      let repoOpt: string | undefined;
      const positionals: string[] = [];
      let afterDash = false;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (afterDash) { positionals.push(a); continue; }
        if (a === "--") { afterDash = true; continue; }
        if (a === "--dry-run") { isDryRun = true; continue; }
        if (a === "--delete") { isDelete = true; continue; }
        if (a === "--repo") { repoOpt = rest[i + 1]; i++; continue; }
        if (a.startsWith("--repo=")) { repoOpt = a.slice("--repo=".length); continue; }
        if (a === "-o" || a === "--push-option" || a === "--receive-pack" || a === "--exec") { i++; continue; }
        if (a.startsWith("--")) continue;
        if (a.startsWith("-") && a.length > 1) {
          if (a.slice(1).includes("n")) isDryRun = true;
          if (a.slice(1).includes("d")) isDelete = true;
          continue;
        }
        positionals.push(a);
      }
      if (isDryRun) continue;
      const remote = positionals[0] || repoOpt;
      const rawRefs = positionals.slice(1);
      const refs = isDelete ? rawRefs.map((r) => (r.startsWith(":") ? r : `:${r}`)) : rawRefs;
      ops.push({ op: "push", dir, remote, refs, segment });
    } else if (sub === "commit") {
      if (rest.some((a) => a === "--dry-run")) continue;
      ops.push({ op: "commit", dir, refs: [], segment });
    } else if (sub === "checkout" || sub === "switch" || sub === "worktree") {
      const created = parseGitBranchCreateOp(sub, rest, dir, segment);
      if (created) ops.push(created);
    } else if (sub === "fetch") {
      const positionals = collectPositionals(
        rest,
        new Set(["--depth", "--deepen", "--shallow-since", "--shallow-exclude", "--negotiation-tip", "-o", "--server-option", "--upload-pack", "--refmap", "--jobs", "-j", "--filter", "--recurse-submodules"]),
        "oj",
      );
      const remote = positionals[0];
      const refs = positionals.slice(1);
      ops.push({ op: "fetch", dir, remote, refs, segment });
    }
  }

  return ops;
}

/**
 * Best-effort read-only extraction of `GIT_SSH_COMMAND` or `git -c core.sshCommand=...` from a shell command,
 * used solely to authenticate short-timeout read-only `git ls-remote` preflight probes without leaking secrets.
 */
export function extractGitSshCommand(
  command: string,
  opts?: { windows?: boolean },
): string | undefined {
  const windows = !!opts?.windows;
  const items = splitShellForInspect(command, windows);
  for (const item of items) {
    if (item.kind !== "segment") continue;
    const tokens = item.tokens;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (/^GIT_SSH_COMMAND=/i.test(tok)) {
        const val = tok.slice(tok.indexOf("=") + 1).trim();
        if (val) return val;
      }
      if (windows && /^\$env:GIT_SSH_COMMAND$/i.test(tok) && tokens[i + 1] === "=" && tokens[i + 2]) {
        const val = tokens[i + 2].trim();
        if (val) return val;
      }
      if (windows && /^\$env:GIT_SSH_COMMAND=/i.test(tok)) {
        const val = tok.slice(tok.indexOf("=") + 1).trim();
        if (val) return val;
      }
      if (tok === "-c" && tokens[i + 1] && /^core\.sshCommand=/i.test(tokens[i + 1])) {
        const val = tokens[i + 1].slice("core.sshCommand=".length).trim();
        if (val) return val;
      }
      if (/^-ccore\.sshCommand=/i.test(tok)) {
        const val = tok.slice("-ccore.sshCommand=".length).trim();
        if (val) return val;
      }
    }
  }
  return undefined;
}

/**
 * True if any command segment executes a mutating Git subcommand (e.g. merge, rebase, cherry-pick,
 * push, pull, fetch, checkout, switch, reset, branch create/delete, worktree add/remove, commit, stash).
 * Uses the redirect-safe inspection splitter so output redirections or comments never cause false positives/negatives.
 */
export function isMutatingGitCommand(
  command: string,
  opts?: { windows?: boolean },
): boolean {
  const windows = !!opts?.windows;
  const items = splitShellForInspect(command, windows);
  for (const item of items) {
    if (item.kind !== "segment") continue;
    const stripped = stripCommandPrefixes(item.tokens);
    if (!stripped.length || !isGitExecutable(stripped[0])) continue;
    const gitArgs = stripped.slice(1);
    const { sub } = parseGitInvocation(gitArgs, undefined, windows);
    if (!sub) continue;
    if (!isReadOnlyGitSegment(gitArgs)) return true;
  }
  return false;
}

export interface GitIdentityInspection {
  /** True when the command executes a Git operation that needs author/committer/tagger identity. */
  needsIdentity: boolean;
  /** Deduplicated target directories for identity-requiring Git operations. */
  dirs: (string | undefined)[];
  /** True when any identity-requiring Git op targets a dynamically computed / unresolvable directory. */
  hasUnresolvedDir: boolean;
  /** True when the command itself sets `user.name` via `git config` (or writes `.gitconfig`/`.git/config`). */
  setsConfigName: boolean;
  /** True when the command itself sets `user.email` via `git config` (or writes `.gitconfig`/`.git/config`). */
  setsConfigEmail: boolean;
  /** True when the command itself explicitly sets `GIT_CONFIG_COUNT` or `GIT_CONFIG_PARAMETERS`. */
  setsGitConfigEnv: boolean;
}

const GIT_CONFIG_READ_OR_DELETE_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--list",
  "-l",
  "--unset",
  "--unset-all",
  "--remove-section",
  "--rename-section",
  "--edit",
  "-e",
]);

const GIT_CONFIG_VALUE_FLAGS = new Set([
  "-f",
  "--file",
  "--blob",
  "--type",
  "--default",
  "--value",
  "--comment",
]);

const GIT_NOTES_MUTATING_SUBS = new Set(["add", "append", "copy", "edit", "merge", "remove"]);
const GIT_STASH_NON_WRITE_SUBS = new Set(["list", "show", "drop", "pop", "apply", "branch", "clear"]);

function hasFlagsBeforeDash(rest: readonly string[], flags: ReadonlySet<string>): boolean {
  for (const a of rest) {
    if (a === "--") break;
    if (flags.has(a)) return true;
  }
  return false;
}

function hasShortFlagBeforeDash(
  rest: readonly string[],
  targetLetters: string,
  valueFlags: ReadonlySet<string> = new Set(),
  shortValueLetters = "",
): boolean {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") break;
    if (valueFlags.has(a)) { i++; continue; }
    if (a.startsWith("--")) continue;
    if (a.startsWith("-") && a.length > 1) {
      const letters = a.slice(1);
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k];
        if (targetLetters.includes(ch)) return true;
        if (shortValueLetters.includes(ch)) {
          if (k === letters.length - 1) i++;
          break;
        }
      }
    }
  }
  return false;
}

function expandKnownPathVars(raw: string, vars: ReadonlyMap<string, string>, windows: boolean): string {
  if (!raw.includes("$") || !vars.size) return raw;
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, braced, simple) => {
    const name = braced || simple;
    const key = windows ? name.toLowerCase() : name;
    return vars.has(key) ? vars.get(key)! : full;
  });
}

function hasUnexpandedPathExpr(val: string | undefined): boolean {
  if (!val) return false;
  return val.includes("$") || val.includes("`") || val === "~" || val.startsWith("~/") || val.startsWith("~\\");
}

function writesGitConfigFileUnquoted(command: string, windows: boolean): boolean {
  let quote: "" | "'" | '"' = "";
  let unquoted = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (windows && ch === "'" && command[i + 1] === "'") { i++; continue; }
      if (ch === "'") quote = "";
      continue;
    }
    if (quote === '"') {
      if ((windows ? ch === "`" : ch === "\\") && i + 1 < command.length) { i++; continue; }
      if (ch === '"') quote = "";
      continue;
    }
    if ((windows ? ch === "`" : ch === "\\") && i + 1 < command.length) {
      unquoted += command[i + 1];
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    unquoted += ch;
  }
  return /(?:>>?|Set-Content|Add-Content|Out-File|\btee\b)[^\r\n;|&]*\.git(?:config|[\\/]config)\b/i.test(unquoted);
}

function isAnnotatedOrSignedTag(rest: readonly string[]): boolean {
  if (hasFlagsBeforeDash(rest, new Set(["--help", "-h", "-d", "--delete", "-l", "--list", "-v", "--verify"]))) {
    return false;
  }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") break;
    if (
      a === "--annotate" ||
      a === "--sign" ||
      a === "--local-user" ||
      a.startsWith("--local-user=") ||
      a === "--message" ||
      a.startsWith("--message=") ||
      a === "--file" ||
      a.startsWith("--file=")
    ) {
      return true;
    }
    if (a.startsWith("--")) continue;
    if (a.startsWith("-") && a.length > 1) {
      const letters = a.slice(1);
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k];
        if ("asumF".includes(ch)) return true;
        if ("dlv".includes(ch)) return false;
      }
    }
  }
  return false;
}

function inspectGitConfigWrite(rest: readonly string[]): { setsName: boolean; setsEmail: boolean } {
  if (hasFlagsBeforeDash(rest, new Set(["--help", "-h"]))) {
    return { setsName: false, setsEmail: false };
  }
  let targetRest = rest;
  if (rest[0] === "get" || rest[0] === "list" || rest[0] === "unset" || rest[0] === "rename-section" || rest[0] === "remove-section" || rest[0] === "edit") {
    return { setsName: false, setsEmail: false };
  }
  if (rest[0] === "set") {
    targetRest = rest.slice(1);
  } else if (hasFlagsBeforeDash(rest, GIT_CONFIG_READ_OR_DELETE_FLAGS)) {
    return { setsName: false, setsEmail: false };
  }
  const positionals = collectPositionals([...targetRest], GIT_CONFIG_VALUE_FLAGS, "f");
  if (positionals.length < 2) return { setsName: false, setsEmail: false };
  const key = positionals[0].toLowerCase();
  const val = positionals[1].trim();
  if (!val) return { setsName: false, setsEmail: false };
  return {
    setsName: key === "user.name",
    setsEmail: key === "user.email",
  };
}

/**
 * Inspects a shell command for Git operations that require author/committer/tagger identity,
 * while also detecting inline `git config` / `GIT_CONFIG_*` overrides in the same command.
 */
export function inspectGitIdentityOperations(
  command: string,
  opts?: { windows?: boolean; defaultDir?: string },
): GitIdentityInspection {
  const windows = !!opts?.windows;
  const items = splitShellForInspect(command, windows);
  const dirStack: Array<{ dir: string | undefined; unresolved: boolean; vars: Map<string, string> }> = [];
  let currentDir = normalizeDirPath(opts?.defaultDir, windows);
  let currentDirUnresolved = false;
  let vars = new Map<string, string>();

  let needsIdentity = false;
  let hasUnresolvedDir = false;
  let setsConfigName = false;
  let setsConfigEmail = false;
  let setsGitConfigEnv = false;
  const dirs: (string | undefined)[] = [];
  const seenDirs = new Set<string>();

  if (writesGitConfigFileUnquoted(command, windows)) {
    setsConfigName = true;
    setsConfigEmail = true;
  }

  const recordDir = (dir: string | undefined, unresolved: boolean) => {
    needsIdentity = true;
    if (unresolved) {
      hasUnresolvedDir = true;
      return;
    }
    const key = dir ?? "__default__";
    if (!seenDirs.has(key)) {
      seenDirs.add(key);
      dirs.push(dir);
    }
  };

  for (const item of items) {
    if (item.kind === "scope_push") {
      dirStack.push({ dir: currentDir, unresolved: currentDirUnresolved, vars: new Map(vars) });
      continue;
    }
    if (item.kind === "scope_pop") {
      const prev = dirStack.pop();
      if (prev) {
        currentDir = prev.dir;
        currentDirUnresolved = prev.unresolved;
        vars = prev.vars;
      }
      continue;
    }

    const rawTokens = item.tokens;
    for (const tok of rawTokens) {
      if (/^GIT_CONFIG_(?:COUNT|PARAMETERS)=/i.test(tok)) setsGitConfigEnv = true;
      if (windows && /^\$env:GIT_CONFIG_(?:COUNT|PARAMETERS)(?:=|$)/i.test(tok)) setsGitConfigEnv = true;
    }

    // Track simple literal variable assignments so `REPO=/abs/path; cd "$REPO" && git commit` resolves cleanly.
    if (windows) {
      if (rawTokens.length === 3 && /^\$([A-Za-z_][A-Za-z0-9_]*)$/.test(rawTokens[0]) && rawTokens[1] === "=") {
        const varName = rawTokens[0].slice(1).toLowerCase();
        const expanded = expandKnownPathVars(rawTokens[2], vars, true);
        if (!hasUnexpandedPathExpr(expanded)) vars.set(varName, expanded);
        else vars.delete(varName);
        continue;
      }
    } else {
      const assignStart = rawTokens[0] === "export" ? 1 : 0;
      if (rawTokens.length > assignStart && rawTokens.slice(assignStart).every((t) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t))) {
        for (const t of rawTokens.slice(assignStart)) {
          const eq = t.indexOf("=");
          const varName = t.slice(0, eq);
          const expanded = expandKnownPathVars(t.slice(eq + 1), vars, false);
          if (!hasUnexpandedPathExpr(expanded)) vars.set(varName, expanded);
          else vars.delete(varName);
        }
        continue;
      }
    }

    const stripped = stripCommandPrefixes(rawTokens);
    if (!stripped.length) continue;

    const cmdBase = stripped[0].toLowerCase().replace(/^.*[/\\]/, "");
    if (CD_COMMAND_NAMES.has(cmdBase)) {
      const rawTarget = extractCdTarget(stripped);
      if (rawTarget === "") {
        // `cd "$(cmd)"` / `cd ""` collapses command substitutions to an empty token in splitShellForInspect.
        currentDirUnresolved = true;
      } else if (rawTarget) {
        const target = expandKnownPathVars(rawTarget, vars, windows);
        if (hasUnexpandedPathExpr(target)) {
          currentDirUnresolved = true;
        } else {
          currentDir = resolveDirStep(currentDir, target, windows);
          currentDirUnresolved = false;
        }
      }
      continue;
    }

    if (!isGitExecutable(stripped[0])) continue;

    // Expand known static path vars inside leading global `-C` / `--work-tree` / `--git-dir` flags only.
    const rawGitArgs = stripped.slice(1);
    const expandedGitArgs = [...rawGitArgs];
    let explicitDirArg = false;
    let explicitDirUnresolved = false;
    for (let idx = 0; idx < rawGitArgs.length; idx++) {
      const arg = rawGitArgs[idx];
      if (arg === "--") break;
      if (arg === "-C" || arg === "--work-tree" || arg === "--git-dir") {
        if (idx + 1 < rawGitArgs.length) {
          explicitDirArg = true;
          const expanded = expandKnownPathVars(rawGitArgs[idx + 1], vars, windows);
          if (hasUnexpandedPathExpr(expanded)) explicitDirUnresolved = true;
          expandedGitArgs[idx + 1] = expanded;
          idx++;
        }
        continue;
      }
      if (arg.startsWith("-C") && arg.length > 2) {
        explicitDirArg = true;
        const expanded = expandKnownPathVars(arg.slice(2), vars, windows);
        if (hasUnexpandedPathExpr(expanded)) explicitDirUnresolved = true;
        expandedGitArgs[idx] = "-C" + expanded;
        continue;
      }
      if (arg.startsWith("--work-tree=")) {
        explicitDirArg = true;
        const expanded = expandKnownPathVars(arg.slice("--work-tree=".length), vars, windows);
        if (hasUnexpandedPathExpr(expanded)) explicitDirUnresolved = true;
        expandedGitArgs[idx] = "--work-tree=" + expanded;
        continue;
      }
      if (arg.startsWith("--git-dir=")) {
        explicitDirArg = true;
        const expanded = expandKnownPathVars(arg.slice("--git-dir=".length), vars, windows);
        if (hasUnexpandedPathExpr(expanded)) explicitDirUnresolved = true;
        expandedGitArgs[idx] = "--git-dir=" + expanded;
        continue;
      }
      if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
        idx++;
        continue;
      }
      if (arg.startsWith("-")) continue;
      break;
    }

    const { sub, rest, dir } = parseGitInvocation(expandedGitArgs, currentDir, windows);
    if (!sub) continue;

    if (sub === "config") {
      const cfg = inspectGitConfigWrite(rest);
      if (cfg.setsName) setsConfigName = true;
      if (cfg.setsEmail) setsConfigEmail = true;
      continue;
    }

    const opDirUnresolved = explicitDirArg ? explicitDirUnresolved : currentDirUnresolved;

    if (sub === "commit") {
      if (hasFlagsBeforeDash(rest, new Set(["--dry-run", "--help", "-h"]))) continue;
      recordDir(dir, opDirUnresolved);
    } else if (sub === "merge") {
      if (hasFlagsBeforeDash(rest, new Set(["--abort", "--quit", "--help", "-h"]))) continue;
      recordDir(dir, opDirUnresolved);
    } else if (sub === "cherry-pick" || sub === "revert") {
      if (
        hasFlagsBeforeDash(rest, new Set(["--abort", "--quit", "--no-commit", "--help", "-h"])) ||
        hasShortFlagBeforeDash(rest, "n", new Set(["-m", "--mainline", "-s", "--strategy", "-X", "--strategy-option", "--cleanup", "-S", "--gpg-sign", "--empty"]), "msX")
      ) {
        continue;
      }
      recordDir(dir, opDirUnresolved);
    } else if (sub === "rebase") {
      if (hasFlagsBeforeDash(rest, new Set(["--abort", "--quit", "--show-current-patch", "--edit-todo", "--help", "-h"]))) continue;
      recordDir(dir, opDirUnresolved);
    } else if (sub === "pull") {
      if (hasFlagsBeforeDash(rest, new Set(["--help", "-h"]))) continue;
      recordDir(dir, opDirUnresolved);
    } else if (sub === "am") {
      if (hasFlagsBeforeDash(rest, new Set(["--abort", "--quit", "--show-current-patch", "--help", "-h"]))) continue;
      recordDir(dir, opDirUnresolved);
    } else if (sub === "stash") {
      if (hasFlagsBeforeDash(rest, new Set(["--help", "-h"]))) continue;
      const firstTok = rest[0]?.toLowerCase();
      if (!firstTok || !GIT_STASH_NON_WRITE_SUBS.has(firstTok)) {
        recordDir(dir, opDirUnresolved);
      }
    } else if (sub === "tag") {
      if (isAnnotatedOrSignedTag(rest)) {
        recordDir(dir, opDirUnresolved);
      }
    } else if (sub === "notes") {
      if (hasFlagsBeforeDash(rest, new Set(["--help", "-h"]))) continue;
      const pos = collectPositionals(rest, new Set(["--ref"]));
      if (pos[0] && GIT_NOTES_MUTATING_SUBS.has(pos[0].toLowerCase())) {
        recordDir(dir, opDirUnresolved);
      }
    } else if (sub === "commit-tree") {
      if (hasFlagsBeforeDash(rest, new Set(["--help", "-h"]))) continue;
      recordDir(dir, opDirUnresolved);
    }
  }

  return {
    needsIdentity,
    dirs,
    hasUnresolvedDir,
    setsConfigName,
    setsConfigEmail,
    setsGitConfigEnv,
  };
}
