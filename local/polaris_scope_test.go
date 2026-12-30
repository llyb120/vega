package main

import (
	"encoding/base64"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

func TestPolarisBoundedWorkspaceRead(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	good := filepath.Join(root, "good.go")
	foreign := filepath.Join(outside, "foreign.go")
	for _, path := range []string{good, foreign} {
		if err := os.WriteFile(path, []byte("package sample"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	read := func(path string, limit int) map[string]any {
		return fileOperation(fileReq{Op: "read_workspace", Cwd: root, Path: path, MaxBytes: limit})
	}
	ok := read(good, 64)
	if ok["error"] != nil || ok["path"] != good {
		t.Fatal(ok)
	}
	data, err := base64.StdEncoding.DecodeString(ok["content"].(string))
	if err != nil || string(data) != "package sample" {
		t.Fatalf("wrong source: %q %v", data, err)
	}
	for _, bad := range []struct {
		path string
		max  int
	}{{good, 2}, {good, -1}, {foreign, 64}, {root, 64}, {filepath.Join(root, "..", "foreign.go"), 64}} {
		if result := read(bad.path, bad.max); result["error"] == nil {
			t.Fatalf("unscoped or oversized read succeeded: %+v", result)
		}
	}
	if err := os.Symlink(foreign, filepath.Join(root, "link.go")); err == nil {
		if result := read(filepath.Join(root, "link.go"), 64); result["error"] == nil {
			t.Fatal("symlink escaped root")
		}
	}
	if err := os.Symlink(outside, filepath.Join(root, "outside")); err == nil {
		if result := read(filepath.Join(root, "outside", "foreign.go"), 64); result["error"] == nil {
			t.Fatal("intermediate symlink escaped root")
		}
	}
}
func TestPolarisNativeAdmittedCatalog(t *testing.T) {
	if _, err := exec.LookPath("rg"); err != nil {
		t.Fatal("native rg is required for Polaris catalog proof")
	}
	root := t.TempDir()
	for _, name := range []string{"a.ts", "b.ts", "c.ts"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("export const x = 1"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	got := globFiles(root, "", 1, true)
	catalog, ok := got["nativeCatalog"].([]string)
	if !ok || len(catalog) != 3 || got["total"] != 1 || got["truncated"] != true {
		t.Fatalf("catalog must not expand normal displayed results: %+v", got)
	}
	plain := globFiles(root, "", 1)
	if _, ok := plain["nativeCatalog"]; ok {
		t.Fatal("legacy glob changed")
	}
	if got["nativeCatalogProtocol"] != "rg-nul-v1" {
		t.Fatal("catalog is not NUL-framed")
	}
	if runtime.GOOS != "windows" {
		for _, name := range []string{".ignore", "hidden.ts", "phantom\nhidden.ts"} {
			body := "synthetic"
			if name == ".ignore" {
				body = "hidden.ts\n"
			}
			if err := os.WriteFile(filepath.Join(root, name), []byte(body), 0600); err != nil {
				t.Fatal(err)
			}
		}
		result := globFiles(root, "", 100, true)
		if _, ok := result["nativeCatalog"]; ok {
			t.Fatalf("malformed filename must withhold proof: %+v", result)
		}
		for _, file := range result["files"].([]string) {
			if file == filepath.Join(root, "hidden.ts") {
				t.Fatal("phantom hidden path entered catalog")
			}
		}
	}
}
