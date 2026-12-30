package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

var defaultIgnoreDirs = map[string]bool{
	".git":          true,
	".hg":           true,
	".svn":          true,
	"node_modules":  true,
	"target":        true,
	"dist":          true,
	"build":         true,
	".output":       true,
	".nitro":        true,
	".next":         true,
	".nuxt":         true,
	".cache":        true,
	".venv":         true,
	"venv":          true,
	"__pycache__":   true,
	"vendor":        true,
	"coverage":      true,
	".cargo-target": true,
}

var binaryExts = map[string]bool{
	".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true, ".bmp": true, ".ico": true,
	".pdf": true, ".zip": true, ".gz": true, ".tar": true, ".7z": true, ".rar": true, ".jar": true,
	".exe": true, ".dll": true, ".so": true, ".dylib": true, ".bin": true, ".o": true, ".a": true, ".pdb": true,
	".woff": true, ".woff2": true, ".ttf": true, ".otf": true,
	".mp3": true, ".mp4": true, ".mov": true, ".avi": true, ".wav": true,
	".sqlite": true, ".db": true, ".wasm": true, ".pyc": true, ".class": true,
}

func globToRegexp(pattern string, caseInsensitive bool) (*regexp.Regexp, error) {
	norm := strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(pattern), "\\", "/"), "./")
	var b strings.Builder
	if strings.Contains(norm, "/") {
		b.WriteByte('^')
	} else {
		b.WriteString("(?:^|/)")
	}
	for i := 0; i < len(norm); {
		ch := norm[i]
		switch ch {
		case '*':
			if i+1 < len(norm) && norm[i+1] == '*' {
				if i+2 < len(norm) && norm[i+2] == '/' {
					b.WriteString("(?:.*/)?")
					i += 3
				} else {
					b.WriteString(".*")
					i += 2
				}
			} else {
				b.WriteString("[^/]*")
				i++
			}
		case '?':
			b.WriteString("[^/]")
			i++
		case '{':
			closeIdx := strings.IndexByte(norm[i+1:], '}')
			if closeIdx > 0 {
				parts := strings.Split(norm[i+1:i+1+closeIdx], ",")
				for k, p := range parts {
					parts[k] = regexp.QuoteMeta(p)
				}
				b.WriteString("(?:")
				b.WriteString(strings.Join(parts, "|"))
				b.WriteByte(')')
				i += closeIdx + 2
			} else {
				b.WriteString(`\{`)
				i++
			}
		default:
			b.WriteString(regexp.QuoteMeta(string(ch)))
			i++
		}
	}
	b.WriteByte('$')
	expr := b.String()
	if caseInsensitive {
		expr = "(?i)" + expr
	}
	return regexp.Compile(expr)
}

func rgExcludeFlags() []string {
	args := make([]string, 0, len(defaultIgnoreDirs)*2)
	for dir := range defaultIgnoreDirs {
		args = append(args, "--glob", "!**/"+dir+"/**")
	}
	return args
}

// A catalog proof needs to know whether native rg emitted any diagnostic,
// without buffering unbounded stderr or changing normal glob behavior.
type observedOutput struct{ seen bool }

func (o *observedOutput) Write(p []byte) (int, error) {
	if len(p) > 0 {
		o.seen = true
	}
	return len(p), nil
}

func globFiles(root, pattern string, maxResults int, recordCatalog ...bool) map[string]any {
	if maxResults <= 0 {
		maxResults = 200
	}
	if maxResults > 500 {
		maxResults = 500
	}
	st, err := os.Stat(root)
	if err != nil {
		return failure(err.Error())
	}
	if !st.IsDir() {
		return failure("Directory required: " + root)
	}

	if rgPath, err := exec.LookPath("rg"); err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		wantCatalog := len(recordCatalog) > 0 && recordCatalog[0]
		args := append([]string{"--files", "--color=never"}, rgExcludeFlags()...)
		if wantCatalog {
			args = append(args, "--null")
		}
		if strings.TrimSpace(pattern) != "" {
			args = append(args, "--glob", strings.TrimSpace(pattern))
		}
		args = append(args, root)
		cmd := exec.CommandContext(ctx, rgPath, args...)
		configureCommand(cmd)
		var stderr observedOutput
		if wantCatalog {
			cmd.Stderr = &stderr
		}
		out, runErr := cmd.Output()
		exitOK := runErr == nil
		if exitErr, ok := runErr.(*exec.ExitError); ok && exitErr.ExitCode() == 1 {
			exitOK = true
		}
		if exitOK {
			var files []string
			malformed := false
			if wantCatalog {
				if len(out) > 0 && out[len(out)-1] != 0 {
					malformed = true
				}
				entries := bytes.Split(out, []byte{0})
				// The final empty entry is the NUL terminator. An unfinished
				// last entry is discarded; no newline may synthesize a path.
				entries = entries[:len(entries)-1]
				for _, entry := range entries {
					line := string(entry)
					if line == "" || !utf8.Valid(entry) || strings.TrimSpace(line) != line || strings.ContainsAny(line, "\r\n") {
						malformed = true
						continue
					}
					if !filepath.IsAbs(line) {
						line = filepath.Join(root, line)
					}
					rel, err := filepath.Rel(root, filepath.Clean(line))
					if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
						malformed = true
						continue
					}
					files = append(files, line)
				}
			} else {
				sc := bufio.NewScanner(bytes.NewReader(out))
				sc.Buffer(make([]byte, 64*1024), 1024*1024)
				for sc.Scan() {
					line := strings.TrimSpace(sc.Text())
					if line == "" {
						continue
					}
					if !filepath.IsAbs(line) {
						line = filepath.Join(root, line)
					}
					files = append(files, line)
				}
			}
			sort.Strings(files)
			var nativeCatalog []string
			if wantCatalog && !malformed && !stderr.seen && len(files) <= 4000 && len(out) < 4<<20 {
				unique := true
				for i := 1; i < len(files); i++ {
					if files[i] == files[i-1] {
						unique = false
						break
					}
				}
				if unique {
					nativeCatalog = files
				}
			}
			truncated := malformed || len(files) > maxResults
			if len(files) > maxResults {
				files = files[:maxResults]
			}
			result := map[string]any{"root": root, "files": files, "total": len(files), "truncated": truncated}
			if nativeCatalog != nil {
				result["nativeCatalog"] = nativeCatalog
				result["nativeCatalogProtocol"] = "rg-nul-v1"
			}
			return result
		}
	}

	var matcher *regexp.Regexp
	if strings.TrimSpace(pattern) != "" {
		matcher, err = globToRegexp(pattern, os.PathSeparator == '\\')
		if err != nil {
			return failure("Invalid glob pattern: " + err.Error())
		}
	}

	files := make([]string, 0, 64)
	truncated := false
	dirsVisited := 0
	const maxDirs = 15000

	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if d.IsDir() {
			if p != root && defaultIgnoreDirs[d.Name()] {
				return filepath.SkipDir
			}
			dirsVisited++
			if dirsVisited > maxDirs {
				truncated = true
				return fs.SkipAll
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		if matcher != nil {
			rel, relErr := filepath.Rel(root, p)
			if relErr != nil || !matcher.MatchString(filepath.ToSlash(rel)) {
				return nil
			}
		}
		if len(files) >= maxResults {
			truncated = true
			return fs.SkipAll
		}
		files = append(files, p)
		return nil
	})
	sort.Strings(files)
	return map[string]any{"root": root, "files": files, "total": len(files), "truncated": truncated}
}

type rgJSONEvent struct {
	Type string `json:"type"`
	Data struct {
		Path struct {
			Text string `json:"text"`
		} `json:"path"`
		Lines struct {
			Text string `json:"text"`
		} `json:"lines"`
		LineNumber int `json:"line_number"`
	} `json:"data"`
}

func grepFiles(root, pattern, globPat string, isRegex, ignoreCase bool, contextLines, maxResults int) map[string]any {
	if pattern == "" {
		return failure("pattern required")
	}
	if maxResults <= 0 {
		maxResults = 60
	}
	if maxResults > 200 {
		maxResults = 200
	}
	if contextLines < 0 {
		contextLines = 0
	}
	if contextLines > 5 {
		contextLines = 5
	}
	st, err := os.Stat(root)
	if err != nil {
		return failure(err.Error())
	}

	const maxBytes = 32 * 1024

	if rgPath, err := exec.LookPath("rg"); err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		args := append([]string{"--json", "--max-filesize", "2M", "--max-count", string(rune(0))}, rgExcludeFlags()...)
		args[4] = fmtInt(maxResults)
		if !isRegex {
			args = append(args, "-F")
		}
		if ignoreCase {
			args = append(args, "-i")
		}
		if contextLines > 0 {
			args = append(args, "-C", fmtInt(contextLines))
		}
		if strings.TrimSpace(globPat) != "" {
			args = append(args, "--glob", strings.TrimSpace(globPat))
		}
		args = append(args, "-e", pattern, "--", root)
		cmd := exec.CommandContext(ctx, rgPath, args...)
		configureCommand(cmd)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		out, runErr := cmd.Output()
		exitOK := runErr == nil
		if exitErr, ok := runErr.(*exec.ExitError); ok {
			if exitErr.ExitCode() == 1 {
				exitOK = true
			} else if exitErr.ExitCode() == 2 && stderr.Len() > 0 {
				return failure("grep error: " + strings.TrimSpace(stderr.String()))
			}
		}
		if exitOK {
			matches := make([]map[string]any, 0, 32)
			ctxBuf := map[string]map[int]string{}
			truncated := false
			totalBytes := 0
			sc := bufio.NewScanner(bytes.NewReader(out))
			sc.Buffer(make([]byte, 64*1024), 2*1024*1024)
			for sc.Scan() {
				var evt rgJSONEvent
				if json.Unmarshal(sc.Bytes(), &evt) != nil {
					continue
				}
				p := strings.TrimSpace(evt.Data.Path.Text)
				if p != "" && !filepath.IsAbs(p) {
					p = filepath.Join(root, p)
				}
				text := strings.TrimRight(evt.Data.Lines.Text, "\r\n")
				if evt.Type == "context" && contextLines > 0 && p != "" && evt.Data.LineNumber > 0 {
					if len(text) > 400 {
						text = text[:400]
					}
					if ctxBuf[p] == nil {
						ctxBuf[p] = map[int]string{}
					}
					ctxBuf[p][evt.Data.LineNumber] = text
					continue
				}
				if evt.Type != "match" || p == "" || evt.Data.LineNumber <= 0 {
					continue
				}
				if len(text) > 500 {
					text = text[:500]
				}
				if len(matches) >= maxResults || totalBytes+len(text)+len(p)+32 > maxBytes {
					truncated = true
					break
				}
				matches = append(matches, map[string]any{"path": p, "line": evt.Data.LineNumber, "text": text})
				totalBytes += len(text) + len(p) + 32
			}
			if contextLines > 0 && len(ctxBuf) > 0 {
				for _, m := range matches {
					p := m["path"].(string)
					ln := m["line"].(int)
					linesMap := ctxBuf[p]
					if linesMap == nil {
						continue
					}
					var before, after []string
					for d := contextLines; d >= 1; d-- {
						if t, ok := linesMap[ln-d]; ok {
							before = append(before, fmtInt(ln-d)+"|"+t)
						}
					}
					for d := 1; d <= contextLines; d++ {
						if t, ok := linesMap[ln+d]; ok {
							after = append(after, fmtInt(ln+d)+"|"+t)
						}
					}
					if len(before) > 0 {
						m["before"] = before
					}
					if len(after) > 0 {
						m["after"] = after
					}
				}
			}
			return map[string]any{"root": root, "matches": matches, "total": len(matches), "truncated": truncated}
		}
	}

	// Pure-Go fallback when rg is not on PATH
	expr := pattern
	if !isRegex {
		expr = regexp.QuoteMeta(pattern)
	}
	if ignoreCase {
		expr = "(?i)" + expr
	}
	re, err := regexp.Compile(expr)
	if err != nil {
		return failure("Invalid grep regex: " + err.Error())
	}
	var globRe *regexp.Regexp
	if strings.TrimSpace(globPat) != "" {
		globRe, err = globToRegexp(globPat, os.PathSeparator == '\\')
		if err != nil {
			return failure("Invalid glob pattern: " + err.Error())
		}
	}

	matches := make([]map[string]any, 0, 32)
	truncated := false
	totalBytes := 0
	scanFile := func(p string) {
		if truncated {
			return
		}
		if binaryExts[strings.ToLower(filepath.Ext(p))] {
			return
		}
		info, err := os.Stat(p)
		if err != nil || !info.Mode().IsRegular() || info.Size() > 2<<20 {
			return
		}
		data, err := os.ReadFile(p)
		if err != nil || bytes.IndexByte(data, 0) >= 0 {
			return
		}
		lines := strings.Split(normalizeToLF(string(data)), "\n")
		for i, line := range lines {
			if !re.MatchString(line) {
				continue
			}
			clipped := line
			if len(clipped) > 500 {
				clipped = clipped[:500]
			}
			if len(matches) >= maxResults || totalBytes+len(clipped)+len(p)+32 > maxBytes {
				truncated = true
				return
			}
			item := map[string]any{"path": p, "line": i + 1, "text": clipped}
			if contextLines > 0 {
				var before, after []string
				for b := i - contextLines; b < i; b++ {
					if b >= 0 {
						t := lines[b]
						if len(t) > 400 {
							t = t[:400]
						}
						before = append(before, fmtInt(b+1)+"|"+t)
					}
				}
				for a := i + 1; a <= i+contextLines && a < len(lines); a++ {
					t := lines[a]
					if len(t) > 400 {
						t = t[:400]
					}
					after = append(after, fmtInt(a+1)+"|"+t)
				}
				if len(before) > 0 {
					item["before"] = before
				}
				if len(after) > 0 {
					item["after"] = after
				}
			}
			matches = append(matches, item)
			totalBytes += len(clipped) + len(p) + 32
		}
	}

	if !st.IsDir() {
		scanFile(root)
	} else {
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if d.IsDir() {
				if p != root && defaultIgnoreDirs[d.Name()] {
					return filepath.SkipDir
				}
				return nil
			}
			if !d.Type().IsRegular() {
				return nil
			}
			if globRe != nil {
				rel, relErr := filepath.Rel(root, p)
				if relErr != nil || !globRe.MatchString(filepath.ToSlash(rel)) {
					return nil
				}
			}
			scanFile(p)
			if truncated {
				return fs.SkipAll
			}
			return nil
		})
	}
	return map[string]any{"root": root, "matches": matches, "total": len(matches), "truncated": truncated}
}

func fmtInt(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
