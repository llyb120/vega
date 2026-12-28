import { extname,posix } from "node:path";
import { extractOutline } from "./code-search";

/** Existing explicit lookup intent, extended only to a bounded list. No
 * caller/relationship, arbitrary task text, path or duplicate-name inference. */
export function parseExplicitDefinitionNames(task: string): string[] | undefined {
  const zh = /^(?:查找|查看|定位|找到|找出|找一下|搜索)\s*(?:以下)?(.+?)\s*(?:的)?(?:定义|实现|源码)[。?？]?$/u.exec(task.trim());
  const en = /^(?:find|locate|show)\s+(?:the\s+)?(?:definitions|implementations)\s+of\s+(.+?)[.?]?$/i.exec(task.trim());
  if (!zh && !en) return;
  const body = (zh || en)![1].replace(/,\s*and\s+/gi, ",");
  const parts = body.split(/\s*(?:、|,|，|和|与|\band\b)\s*/i);
  if (parts.length < 2 || parts.length > 4) return;
  const names: string[] = [];
  for (const part of parts) {
    const id = /^(?:`([A-Za-z_][A-Za-z0-9_]{2,79})`|([A-Za-z_][A-Za-z0-9_]{2,79}))(?:\(\))?$/.exec(part.trim());
    const name = id?.[1] || id?.[2];
    if (!name || (!name.includes("_") && !/[A-Z]/.test(name.slice(1))) || names.includes(name)) return;
    names.push(name);
  }
  return names;
}
const JS_LIKE = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);
type ExactFile = { file: string; abs: string; text: string };
export type ExactDefinition = { file: string; abs: string; name: string; start: number; end: number };

/** A conservative lexical mask for ordinary JS/TS source, not an AST.
 * Unknown interpolation/regex/multiline literals fall back to the selector,
 * rather than calling string/comment text a real function or guessing scope. */
function maskOrdinaryCode(text: string): {code:string; withoutComments:string} | undefined {
  const chars = text.split(""), withoutComments=text.split("");
  let mode: "code" | "line" | "block" | "'" | '"' = "code", escaped = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i], next = chars[i + 1];
    if (mode === "line") {
      if (ch === "\n") mode = "code"; else chars[i] = withoutComments[i] = " ";
    } else if (mode === "block") {
      if (ch === "*" && next === "/") { chars[i] = withoutComments[i] = " "; i++; chars[i] = withoutComments[i] = " "; mode = "code"; }
      else if (ch !== "\n") chars[i] = withoutComments[i] = " ";
    } else if (mode === "'" || mode === '"') {
      if (ch === "\n") return;
      chars[i] = " ";
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === mode) mode = "code";
    } else if (ch === "'" || ch === '"') {
      mode = ch; chars[i] = " ";
    } else if (ch === "/" && next === "/") {
      chars[i] = withoutComments[i] = " "; i++; chars[i] = withoutComments[i] = " "; mode = "line";
    } else if (ch === "/" && next === "*") {
      chars[i] = withoutComments[i] = " "; i++; chars[i] = withoutComments[i] = " "; mode = "block";
    } else if (ch === "/" || ch === "`" || ch === "\\") return;
  }
  if (mode !== "code" && mode !== "line") return;
  return {code:chars.join(""),withoutComments:withoutComments.join("")};
}
function outlineKey(text: string, file: string) {
  const items = extractOutline(text, file, 300);
  if (items.length >= 300) return;
  return items.map(i => [i.name,i.kind,i.line] as const);
}
function definitionEnd(lines: readonly string[], i: number, openParen: number): number | undefined {
  const first = lines[i];
  let depth = 0, j = openParen;
  for (; j < first.length; j++) {
    if (first[j] === "(") depth++;
    else if (first[j] === ")" && --depth === 0) break;
  }
  if (j === first.length || depth !== 0) return;
  // Ordinary same-line body start, including a simple return type. Complex
  // type signatures or delayed/multiline openers remain on the normal path.
  const tail = first.slice(j + 1);
  const opener = /^\s*(?::\s*[A-Za-z0-9_.$<>\[\]|&? ]+)?\s*\{/.exec(tail);
  if (!opener) return;
  const start = j + opener[0].length;
  let braces = 0;
  for (let n = i; n < Math.min(lines.length, i + 160); n++) {
    const line = lines[n];
    for (let k = n === i ? start : 0; k < line.length; k++) {
      if (line[k] === "{") braces++;
      else if (line[k] === "}" && --braces === 0)
        return /^\s*;?\s*$/.test(line.slice(k + 1)) ? n + 1 : undefined;
    }
  }
}
/** Indisputable ordinary references only. A shadow binding, parameter, alias,
 * property, computed access, unknown syntax or other occurrence is ambiguous. */
function ordinaryImport(raw:string,line:string,name:string):string|undefined {
  const imported=/^\s*import\s*\{\s*([A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*\s*,?)\s*}\s*from\s*(["'])(\.\/[^"'\\]+)\2\s*;?\s*$/.exec(raw);
  return imported&&/^\s*import\s*\{/.test(line)&&imported[1].split(",").map(s=>s.trim()).includes(name)?imported[3]:undefined;
}
function ordinaryReference(line: string, at: number, name: string): boolean {
  if (!/^\s*\(/.test(line.slice(at + name.length))) return false;
  const prefix = line.slice(0, at);
  if (/^\s*return(?:\s+await)?\s+$/.test(prefix)) return true;
  if (/^\s*return\b[^{}]*[+*-]\s*$/.test(prefix)) return true;
  const assign = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?$/.exec(prefix);
  return !!assign && assign[1] !== name;
}

/** All requested names must have one real ordinary top-level definition.
 * Every other code occurrence must be a known reference; incomplete scope
 * and ambiguity return nothing so the existing selector sees the whole task. */
export function proveExplicitDefinitions(names: readonly string[], files: readonly ExactFile[], catalog:readonly string[]): ExactDefinition[] | undefined {
  const found = new Map<string, ExactDefinition>();
  const imports:Array<{name:string;source:string;specifier:string}>=[];
  const occurrence = new RegExp(`(?<![A-Za-z0-9_$])(?:${names.join("|")})(?![A-Za-z0-9_$])`, "g");
  for (const file of files) {
    if (!JS_LIKE.has(extname(file.abs).toLowerCase())) return;
    const raw = file.text.replace(/\r\n/g, "\n");
    const lex = maskOrdinaryCode(raw);
    if (!lex || lex.withoutComments.includes("\\u")) return;
    const masked=lex.code;
    // Literal names inside string keys/exports may represent another symbol.
    // Do not infer they are references or ordinary code.
    for(const hit of lex.withoutComments.matchAll(occurrence))
      if(masked.slice(hit.index!,hit.index!+hit[0].length)!==hit[0])return;
    // Refuse a misleading regex outline (e.g. a fake function in a block
    // comment) and any cap hit; keep the existing source assembler untouched.
    const before = outlineKey(raw, file.abs), outline = outlineKey(masked, file.abs);
    if (!before || !outline || JSON.stringify(before) !== JSON.stringify(outline)) return;
    const lines = masked.split("\n"), rawLines = raw.split("\n");
    let depth = 0;
    for (const [i, line] of lines.entries()) {
      for (const m of line.matchAll(occurrence)) {
        const name = m[0], at = m.index!;
        const prefix = line.slice(0, at);
        const isDecl = depth === 0 &&
          /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+$/.test(prefix) &&
          /^\s*\(/.test(line.slice(at + name.length));
        if (!isDecl) {
          const imported=ordinaryImport(rawLines[i],line,name);
          if(imported)imports.push({name,source:file.file,specifier:imported});
          else if (!ordinaryReference(line, at, name)) return;
          continue;
        }
        if (found.has(name) || outline.filter(([sym]) => sym === name).length !== 1 ||
            !outline.some(([sym, kind, ln]) => sym === name && kind === "fn" && ln === i + 1)) return;
        const openParen = line.indexOf("(", at + name.length);
        const end = definitionEnd(lines, i, openParen);
        if (!end) return;
        found.set(name, { file: file.file, abs: file.abs, name, start: i + 1, end });
      }
      for (const ch of line) {
        if (ch === "{") depth++;
        else if (ch === "}" && --depth < 0) return;
      }
    }
    if (depth !== 0) return;
  }
  if(found.size!==names.length)return;
  // A named import is not proof that some other module binds the same
  // implementation. Compare to the original admitted catalog only; do not
  // resolve/read a new target or choose between extension/index alternatives.
  const admitted=new Set(catalog);
  for(const {name,source,specifier} of imports){
    const target=posix.normalize(posix.join(posix.dirname(source),specifier));
    if(target===".."||target.startsWith("../")||target.startsWith("/"))return;
    const options=[...admitted].filter(f=>f===target||f.startsWith(target+".")||f.startsWith(target+"/"));
    if(options.length!==1||options[0]!==found.get(name)!.file)return;
  }
  return names.map(n => found.get(n)!);
}
