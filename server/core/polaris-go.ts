/**
 * Narrow Go dependency proof for Polaris. Pure over the caller-authorized
 * catalog and read capability: never resolve through go env/list, the host
 * filesystem, vendor, replacement modules or external packages.
 */
import type { PolarisDependencyRequest, PolarisDependencyResult } from "./polaris-dependency-contract";

type Token = { v: string; line: number; end: number; id?: boolean; literal?: boolean };
type Comment = { v: string; line: number; end: number };
type Lex = { tokens: Token[]; pairs: Map<number, number>; comments: Comment[] };
type Import = { alias?: string; path: string };
type Func = { name: string; start: number; end: number; header: number; open: number; close: number; method: boolean };
type GoFile = Lex & { pkg: string; imports: Import[]; funcs: Func[]; globals: Set<string>; packageLine: number };
type Applicable = -1 | 0 | 1; // inactive, unknown, active
type Target = { os: string; arch?: string; cgo?: boolean };
type Call = { name: string; qualifier?: string };
const osNames = new Set("aix android darwin dragonfly freebsd hurd illumos ios js linux nacl netbsd openbsd plan9 solaris wasip1 windows zos".split(" "));
const archNames = new Set("386 amd64 amd64p32 arm arm64 loong64 mips mipsle mips64 mips64le mips64p32 mips64p32le ppc64 ppc64le riscv64 s390x wasm armbe arm64be ppc riscv s390 sparc sparc64".split(" "));
const retiredArch = new Set("armbe arm64be ppc riscv s390 sparc".split(" "));
const keywords = new Set("if for switch select range return go defer func var type const map struct interface chan case fallthrough default break goto continue else import package".split(" "));
const builtins = new Set("append cap clear close complex copy delete imag len make max min new panic print println real recover bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any comparable".split(" "));
const empty = (): PolarisDependencyResult => ({ targets: [], suppressLocalNames: [] });
const dirOf = (file: string) => file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
const under = (dir: string, name: string) => dir ? dir + "/" + name : name;
const basename = (file: string) => file.slice(file.lastIndexOf("/") + 1);
const safePath = (file: string) => !!file && !/[\\:\x00-\x1f]/.test(file) &&
  file.split("/").every(part => !!part && part !== "." && part !== ".." && part !== "vendor" && part !== ".git");
const ownAncestors = (dir: string): string[] => {
  const result = [dir];
  while (dir) { dir = dirOf(dir); result.push(dir); }
  return result;
};
function and(a: Applicable, b: Applicable): Applicable {
  return a === -1 || b === -1 ? -1 : a === 1 && b === 1 ? 1 : 0;
}
function negate(a: Applicable): Applicable { return a === 0 ? 0 : a === 1 ? -1 : 1; }

function lex(text: string): Lex | null {
  const tokens: Token[] = [], comments: Comment[] = [], pairs = new Map<number, number>();
  const opens: number[] = [];
  const identifier = /[\p{L}_][\p{L}\p{N}_]*/uy;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0, line = 1;
  const push = (v: string, start: number, extra?: Partial<Token>) => {
    const index = tokens.length;
    tokens.push({ v, line: start, end: line, ...extra });
    if (v === "(" || v === "[" || v === "{") opens.push(index);
    if (v === ")" || v === "]" || v === "}") {
      const left = opens.pop();
      if (left === undefined || tokens[left].v !== ({ ")": "(", "]": "[", "}": "{" } as Record<string, string>)[v]) return false;
      pairs.set(left, index);
    }
    return true;
  };
  while (i < text.length) {
    const c = text[i];
    if (c === "\n") { line++; i++; continue; }
    if (c === " " || c === "\r" || c === "\t") { i++; continue; }
    const start = i, startLine = line;
    if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end;
      comments.push({ v: text.slice(start, i), line, end: line }); continue;
    }
    if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) return null;
      i = end + 2;
      for (let j = start; j < i; j++) if (text[j] === "\n") line++;
      comments.push({ v: text.slice(start, i), line: startLine, end: line }); continue;
    }
    if (c === '"' || c === "'" || c === "\x60") {
      i++;
      while (i < text.length && text[i] !== c) {
        if (text[i] === "\n") {
          if (c !== "\x60") return null;
          line++;
        }
        if (text[i] === "\\" && c !== "\x60") {
          if (i + 1 >= text.length || text[i + 1] === "\n") return null;
          i++;
        }
        i++;
      }
      if (i >= text.length) return null;
      i++; push(text.slice(start, i), startLine, { literal: true }); continue;
    }
    identifier.lastIndex = i;
    const id = identifier.exec(text);
    if (id) { i = identifier.lastIndex; push(id[0], startLine, { id: true }); continue; }
    if (/[0-9]/.test(c)) {
      i++; while (i < text.length && /[A-Za-z0-9_.]/.test(text[i])) i++;
      push(text.slice(start, i), startLine, { literal: true }); continue;
    }
    const pair = text.slice(i, i + 2);
    const v = [":=", "++", "--", "<-", "&&", "||", "==", "!=", "<=", ">="].includes(pair) ? pair : c;
    i += v.length;
    if (!push(v, startLine)) return null;
  }
  return opens.length ? null : { tokens, pairs, comments };
}
function canEnd(t?: Token): boolean {
  return !!t && (!!(t.id || t.literal) || [")", "]", "}", "++", "--"].includes(t.v));
}
function statementEnd(l: Lex, start: number, limit: number): number {
  let i = start;
  while (i < limit) {
    if (i > start && l.tokens[i].line > l.tokens[i - 1].end && canEnd(l.tokens[i - 1])) break;
    if (l.tokens[i].v === ";") break;
    i = (l.pairs.get(i) ?? i) + 1;
  }
  return i;
}
function declNames(l: Lex, from: number, end: number, result: Set<string>): void {
  if (from >= end) return;
  if (l.tokens[from]?.v === "(") {
    const close = l.pairs.get(from);
    if (close === undefined || close >= end) return;
    for (let i = from + 1; i < close;) {
      if (l.tokens[i].v === ";") { i++; continue; }
      const next = statementEnd(l, i, close);
      declNames(l, i, next, result);
      i = Math.max(i + 1, next);
    }
    return;
  }
  let i = from;
  while (i < end && l.tokens[i].id) {
    result.add(l.tokens[i].v);
    if (l.tokens[i + 1]?.v !== ",") break;
    i += 2;
  }
}
function literalPath(t?: Token): string | null {
  if (!t?.literal || !['"', "\x60"].includes(t.v[0])) return null;
  const path = t.v.slice(1, -1);
  // Escaped import paths and non-portable names aren't proof.
  return /^[A-Za-z0-9._~/-]+$/.test(path) && safePath(path) ? path : path === "C" ? path : null;
}
function parseFile(text: string): GoFile | null {
  const l = lex(text);
  if (!l) return null;
  const { tokens: t, pairs } = l;
  if (t[0]?.v !== "package" || !t[1]?.id) return null;
  const pkg = t[1].v, packageLine = t[0].line, imports: Import[] = [], funcs: Func[] = [], globals = new Set<string>();
  let i = 2;
  function skipSemi() { while (t[i]?.v === ";") i++; }
  function importSpec(): boolean {
    let alias: string | undefined;
    if (t[i]?.id || t[i]?.v === ".") alias = t[i++].v;
    const path = literalPath(t[i++]);
    if (!path) return false;
    imports.push({ alias, path });
    return true;
  }
  skipSemi();
  while (t[i]?.v === "import") {
    i++;
    if (t[i]?.v === "(") {
      const close = pairs.get(i++);
      if (close === undefined) return null;
      skipSemi();
      while (i < close) {
        if (!importSpec() || i > close) return null;
        if (i < close && t[i]?.v !== ";" && t[i].line === t[i - 1].end) return null;
        skipSemi();
      }
      i++;
    } else if (!importSpec()) return null;
    skipSemi();
  }
  while (i < t.length) {
    skipSemi(); if (i >= t.length) break;
    const start = i, kind = t[i++].v;
    if (kind === "var" || kind === "const" || kind === "type") {
      const end = statementEnd(l, i, t.length);
      if (end <= i) return null;
      declNames(l, i, end, globals);
      i = end; continue;
    }
    if (kind !== "func") return null;
    let method = false;
    if (t[i]?.v === "(") { method = true; const close = pairs.get(i); if (close === undefined) return null; i = close + 1; }
    if (!t[i]?.id) return null;
    const name = t[i++].v;
    if (t[i]?.v === "[") { const close = pairs.get(i); if (close === undefined) return null; i = close + 1; }
    if (t[i]?.v !== "(" || pairs.get(i) === undefined) return null;
    i = pairs.get(i)! + 1;
    let open = -1, close = -1;
    while (i < t.length) {
      if (t[i].v === ";" || (t[i].line > t[i - 1].end && canEnd(t[i - 1]))) break;
      if (t[i].v === "{") {
        // Anonymous struct/interface result type, not the function body.
        if (t[i - 1].v === "struct" || t[i - 1].v === "interface") {
          i = pairs.get(i)! + 1; continue;
        }
        open = i; close = pairs.get(i)!; i = close + 1; break;
      }
      i = (pairs.get(i) ?? i) + 1;
    }
    funcs.push({ name, start: t[start].line, end: t[Math.max(start, i - 1)].end, header: start, open, close, method });
  }
  return { ...l, pkg, imports, funcs, globals, packageLine };
}

function explicitTarget(task: string): Target | null {
  if (/(?:-tags\b|\bGOFLAGS\b)/.test(task)) return null;
  const values = new Map<string, string>();
  for (const match of task.matchAll(/\b(GOOS|GOARCH|CGO_ENABLED)\s*=/g)) {
    const tail = task.slice(match.index! + match[0].length).trimStart();
    const v = tail.split(/[\s,;，；。、)）]/, 1)[0];
    if (!/^[A-Za-z0-9_]+$/.test(v) || (values.has(match[1]) && values.get(match[1]) !== v)) return null;
    values.set(match[1], v);
  }
  const os = values.get("GOOS"), arch = values.get("GOARCH"), cgo = values.get("CGO_ENABLED");
  if (!os || !["windows", "linux"].includes(os) || (arch && (!archNames.has(arch) || retiredArch.has(arch))) ||
    (cgo !== undefined && cgo !== "0" && cgo !== "1")) return null;
  return { os, arch, cgo: cgo === undefined ? undefined : cgo === "1" };
}
function tag(target: Target | null, name: string): Applicable {
  if (!target) return 0;
  if (osNames.has(name)) return name === target.os ? 1 : -1;
  if (archNames.has(name)) return target.arch === undefined ? 0 : name === target.arch ? 1 : -1;
  if (name === "unix") return target.os === "linux" ? 1 : -1;
  if (name === "cgo") return target.cgo === undefined ? 0 : target.cgo ? 1 : -1;
  return 0;
}
function nameApplicability(file: string, target: Target | null): Applicable {
  const name = basename(file);
  if (name.startsWith(".") || name.startsWith("_") || name.endsWith("_test.go")) return -1;
  const stem = name.split(".")[0], parts = stem.split("_");
  if (parts.length < 2) return 1;
  const suffix = parts.pop()!;
  if (suffix === "test") return -1;
  if (archNames.has(suffix)) {
    const arch = tag(target, suffix), prev = parts.length > 1 ? parts.pop()! : "";
    return osNames.has(prev) ? and(arch, tag(target, prev)) : arch;
  }
  return osNames.has(suffix) ? tag(target, suffix) : 1;
}
function fileApplicability(file: string, source: string, g: GoFile, target: Target | null): Applicable {
  let current = nameApplicability(file, target);
  if (current === -1) return -1;
  if (g.imports.some(i => i.path === "C")) current = and(current, tag(target, "cgo"));
  let expr: string | undefined, constraintEnd = 0;
  for (const comment of g.comments.filter(c => c.line < g.packageLine)) {
    if (!comment.v.startsWith("//")) continue;
    const v = comment.v.trim();
    if (/^\/\/\s*\+build\b/.test(v)) return and(current, 0);
    if (v.startsWith("//go:build")) {
      if (expr !== undefined || !/^\/\/go:build\s+/.test(v)) return and(current, 0);
      expr = v.slice("//go:build".length).trim(); constraintEnd = comment.end;
    }
  }
  if (expr === undefined) return current;
  // Unknown target, legacy/compound/custom directives, or malformed header
  // cannot establish a particular build's definition.
  if (!target || /[()|]/.test(expr) || !expr || !source.split(/\r?\n/).slice(constraintEnd, g.packageLine - 1).some(line => !line.trim())) return and(current, 0);
  for (const part of expr.split("&&")) {
    const raw = part.trim(), not = raw.startsWith("!"), name = not ? raw.slice(1).trim() : raw;
    if (!/^[A-Za-z0-9_.]+$/.test(name)) return and(current, 0);
    current = and(current, not ? negate(tag(target, name)) : tag(target, name));
  }
  return current;
}
function localShadow(g: GoFile, f: Func): Set<string> {
  const t = g.tokens, names = new Set<string>();
  // Parameters, receiver, named results and type parameters: conservative
  // over the entire caller (also for a narrow selected body range).
  for (let i = f.header + 1; i < f.open; i++) if (t[i].id) names.add(t[i].v);
  // The function's declaration name is not a parameter unless another
  // occurrence in the header actually introduces it.
  const occurrences = t.slice(f.header + 1, f.open).filter(x => x.id && x.v === f.name).length;
  if (occurrences === 1) names.delete(f.name);
  for (let i = f.open + 1; i < f.close; i++) {
    if (["var", "const", "type"].includes(t[i].v)) {
      declNames(g, i + 1, statementEnd(g, i + 1, f.close), names);
    }
    if (t[i].v === ":=") {
      for (let j = i - 1; j > f.open && t[j].id;) {
        names.add(t[j].v);
        if (t[j - 1]?.v !== ",") break;
        j -= 2;
      }
    }
    // Nested anonymous functions may introduce parameter/return names.
    if (t[i].v === "func") {
      let j = i + 1;
      while (j < f.close && t[j].v !== "{" && t[j].v !== ";" &&
        !(t[j].line > t[j - 1].end && canEnd(t[j - 1]))) {
        const stop = g.pairs.get(j) ?? j;
        for (let k = j; k <= stop; k++) if (t[k].id) names.add(t[k].v);
        j = stop + 1;
      }
    }
  }
  return names;
}
function selectedCalls(g: GoFile, ranges: readonly [number, number][], source: string): { calls: Call[]; suppress: Set<string> } {
  const selected = (line: number) => ranges.some(([a, b]) => line >= a && line <= b);
  const t = g.tokens, calls: Call[] = [], suppress = new Set<string>();
  const selectedIdentifiers = new Set(t.filter(x => x.id && selected(x.line)).map(x => x.v));
  // Generic old fallback scans comments and string literals too. Do not
  // remove genuine non-call same-file references; suppress only names
  // whose occurrence in the selection is exclusively non-code.
  const selectedText = source.split(/\r?\n/).filter((_, i) => selected(i + 1)).join("\n");
  for (const f of g.funcs) if (!selectedIdentifiers.has(f.name) && selectedText.includes(f.name)) suppress.add(f.name);
  for (const f of g.funcs) {
    if (f.open < 0 || !ranges.some(([a, b]) => a <= f.end && b >= f.start)) continue;
    const shadow = localShadow(g, f);
    for (let i = f.open + 1; i < f.close; i++) {
      if (!t[i].id || keywords.has(t[i].v) || !selected(t[i].line)) continue;
      const generic = t[i + 1]?.v === "[" && t[(g.pairs.get(i + 1) ?? i) + 1]?.v === "(";
      if (t[i + 1]?.v !== "(" && !generic) continue;
      const name = t[i].v, selector = t[i - 1]?.v === ".";
      if (selector) {
        suppress.add(name);
        const q = t[i - 2], prev = t[i - 3]?.v;
        if (!q?.id || q.v === "_" || prev === "." || generic || shadow.has(q.v)) continue;
        calls.push({ name, qualifier: q.v });
      } else {
        const blocked = generic || shadow.has(name) || g.imports.some(x => x.alias === ".") || builtins.has(name);
        if (blocked) suppress.add(name);
        else calls.push({ name });
      }
    }
  }
  return { calls, suppress };
}
function moduleName(text: string): string | null {
  if (/^\s*replace\b/m.test(text)) return null;
  const directives = text.split(/\r?\n/).filter(line => /^\s*module\b/.test(line));
  if (directives.length !== 1) return null;
  const m = directives[0].match(/^\s*module\s+(?:"([A-Za-z0-9._~/-]+)"|([A-Za-z0-9._~/-]+))\s*(?:\/\/.*)?$/);
  const name = m?.[1] ?? m?.[2];
  return name && safePath(name) ? name : null;
}

export async function proveGoDependencies(request: PolarisDependencyRequest): Promise<PolarisDependencyResult> {
  const { seed, ranges, catalog, task } = request;
  if (!safePath(seed.file) || !seed.file.endsWith(".go") || Buffer.byteLength(seed.text) > 65 * 1024 || !ranges.length ||
      ranges.some(([a, b]) => !Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < a)) return empty();
  const parsedSource = parseFile(seed.text);
  if (!parsedSource) {
    // Unsupported scope cannot authorize even the old lexical call guess.
    const selected = seed.text.split(/\r?\n/).filter((_, i) => ranges.some(([a, b]) => i + 1 >= a && i + 1 <= b)).join("\n");
    return { targets: [], suppressLocalNames: [...new Set([...selected.matchAll(/\b([A-Za-z_]\w*)\s*(?:\(|\[)/g)].map(m => m[1]))] };
  }
  const source: GoFile = parsedSource;
  const { calls, suppress } = selectedCalls(source, ranges, seed.text);
  const result: PolarisDependencyResult = { targets: [], suppressLocalNames: [] };
  const finish = () => ({ ...result, suppressLocalNames: [...suppress] });
  if (!calls.length) return finish();
  const fileSet = new Set(catalog.filter(safePath)), ownDir = dirOf(seed.file), target = explicitTarget(task);
  const seedActive = fileApplicability(seed.file, seed.text, source, target) === 1;
  if (!seedActive) { for (const c of calls) suppress.add(c.name); return finish(); }
  if (!request.catalogComplete || !fileSet.has(seed.file)) {
    // Retain the old ordinary same-file helper only if we know it is a
    // free body in this active file. Do not infer cross-file uniqueness.
    for (const c of calls) if (c.qualifier || !source.funcs.some(f => !f.method && f.open >= 0 && f.name === c.name)) suppress.add(c.name);
    return finish();
  }
  const bound = (n: number) => Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  const maxTargets = bound(request.maxTargets);
  let filesLeft = bound(request.maxFiles), bytesLeft = bound(request.maxSourceBytes), outputLeft = bound(request.maxSourceBytes);
  const byDir = new Map<string, string[]>();
  for (const path of fileSet) if (path.endsWith(".go")) {
    const dir = dirOf(path), old = byDir.get(dir);
    if (old) old.push(path); else byDir.set(dir, [path]);
  }
  const readCache = new Map<string, Promise<string | null>>([[seed.file, Promise.resolve(seed.text)]]);
  function read(file: string): Promise<string | null> {
    const cached = readCache.get(file); if (cached) return cached;
    if (!fileSet.has(file) || filesLeft <= 0 || bytesLeft <= 0) return Promise.resolve(null);
    filesLeft--;
    const loaded = Promise.resolve().then(() => request.read(file)).catch(() => null).then(text => {
      if (typeof text !== "string") return null;
      const bytes = Buffer.byteLength(text);
      if (bytes > bytesLeft || bytes > 65 * 1024) { bytesLeft = Math.max(0, bytesLeft - bytes); return null; }
      bytesLeft -= bytes;
      return text;
    });
    readCache.set(file, loaded);
    return loaded;
  }
  const packageCache = new Map<string, Promise<Array<{ file: string; text: string; parsed: GoFile; applicable: Applicable }> | null>>();
  function packageFiles(dir: string) {
    const cached = packageCache.get(dir); if (cached) return cached;
    const work = (async () => {
      // Like Nova's local-import extension, only the same-package lookup
      // may use an explicit build target. An imported dependency is admitted
      // only when its body is independently target-neutral.
      const packageTarget = dir === ownDir ? target : null;
      const files = (byDir.get(dir) ?? []).filter(path => nameApplicability(path, packageTarget) !== -1);
      if (!files.length || files.filter(f => !readCache.has(f)).length > filesLeft) return null;
      const parsed: Array<{ file: string; text: string; parsed: GoFile; applicable: Applicable }> = [];
      for (let i = 0; i < files.length; i += 4) {
        // Capability caps actual source bytes/files; bounded parallelism
        // prevents unrelated package reads from serially delaying the proof.
        const batch = await Promise.all(files.slice(i, i + 4).map(async file => {
          const text = await read(file), g = file === seed.file ? source : text === null ? null : parseFile(text);
          return text !== null && g ? { file, text, parsed: g, applicable: fileApplicability(file, text, g, packageTarget) } : null;
        }));
        if (batch.some(x => x === null)) return null;
        parsed.push(...batch.filter((x): x is NonNullable<typeof x> => x !== null));
      }
      return parsed;
    })();
    packageCache.set(dir, work); return work;
  }
  const moduleFile = ownAncestors(ownDir).map(d => under(d, "go.mod")).find(f => fileSet.has(f));
  let moduleProof: Promise<string | null> | undefined;
  async function importDirectory(qualifier: string): Promise<{ dir: string; declaredAlias?: string } | null> {
    const choices = source.imports.filter(im => im.alias === qualifier || (!im.alias && basename(im.path) === qualifier));
    if (choices.length !== 1 || !moduleFile) return null;
    const im = choices[0];
    if (!im.path.includes("/") || ownAncestors(ownDir).some(d => fileSet.has(under(d, "go.work")))) return null;
    const mod = await (moduleProof ??= read(moduleFile).then(text => text === null ? null : moduleName(text)));
    if (!mod || (im.path !== mod && !im.path.startsWith(mod + "/"))) return null;
    const remainder = im.path === mod ? "" : im.path.slice(mod.length + 1);
    const dir = remainder ? under(dirOf(moduleFile), remainder) : dirOf(moduleFile);
    if (dir && !safePath(dir)) return null;
    if (dir === ownDir) return null; // self import cannot prove a Go call
    if (ownAncestors(dir).map(d => under(d, "go.mod")).find(f => fileSet.has(f)) !== moduleFile ||
      ownAncestors(dir).some(d => fileSet.has(under(d, "go.work")))) return null;
    return { dir, declaredAlias: im.alias };
  }
  const seen = new Set<string>(), processed = new Set<string>();
  for (const call of calls) {
    if (result.targets.length >= maxTargets || outputLeft <= 0) break;
    const callKey = (call.qualifier ?? "") + ":" + call.name;
    if (processed.has(callKey)) continue;
    processed.add(callKey);
    let dir = ownDir, requiredPkg: string | undefined = source.pkg;
    if (call.qualifier) {
      const info = await importDirectory(call.qualifier);
      if (!info) continue;
      dir = info.dir; requiredPkg = info.declaredAlias ? undefined : call.qualifier;
    }
    const pkg = await packageFiles(dir);
    if (!pkg) {
      // If no package proof can be acquired, do not use a guessed cross-file
      // helper. A known ordinary same-file helper remains on the old path.
      if (!call.qualifier && !source.funcs.some(f => f.name === call.name && !f.method && f.open >= 0)) suppress.add(call.name);
      continue;
    }
    const activePackages = new Set(pkg.filter(p => p.applicable === 1).map(p => p.parsed.pkg));
    if (activePackages.size !== 1 || (requiredPkg && !activePackages.has(requiredPkg))) { suppress.add(call.name); continue; }
    const actualPkg = [...activePackages][0];
    if (call.qualifier && !/^\p{Lu}/u.test(call.name)) continue; // imported body must be exported
    let hit: { file: string; start: number; end: number } | undefined, ambiguous = false;
    for (const p of pkg) {
      if (p.applicable === -1) continue;
      // A different active/possibly active package in one directory is
      // not a trustworthy package identity.
      if (p.parsed.pkg !== actualPkg) { ambiguous = true; break; }
      if (p.parsed.globals.has(call.name)) { ambiguous = true; break; }
      for (const f of p.parsed.funcs.filter(f => !f.method && f.name === call.name)) {
        if (p.applicable !== 1 || f.open < 0 || hit) { ambiguous = true; break; }
        hit = { file: p.file, start: f.start, end: f.end };
      }
      if (ambiguous) break;
    }
    if (ambiguous || !hit) { suppress.add(call.name); continue; }
    if (hit.file === seed.file && ranges.some(([a, b]) => a <= hit!.end && b >= hit!.start)) continue;
    // Exact same-file dependency goes through the same proof path; generic
    // text matching must not clip or duplicate it.
    suppress.add(call.name);
    const key = hit.file + ":" + hit.start + ":" + hit.end;
    if (!seen.has(key)) {
      const hitText = pkg.find(p => p.file === hit!.file)!.text.split(/\r?\n/).slice(hit.start - 1, hit.end).join("\n");
      const bytes = Buffer.byteLength(hitText);
      if (bytes > outputLeft) continue;
      outputLeft -= bytes; seen.add(key); result.targets.push(hit);
    }
  }
  return finish();
}
