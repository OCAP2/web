package buildings

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func makeMinimalGlb(t *testing.T, payload byte) ([]byte, string) {
	t.Helper()
	buf := make([]byte, 24)
	copy(buf[0:4], "glTF")
	buf[4] = 2
	buf[8] = 24
	buf[20] = payload
	sum := sha256.Sum256(buf)
	return buf, hex.EncodeToString(sum[:])
}

func TestIsValidHash(t *testing.T) {
	_, valid := makeMinimalGlb(t, 1)
	if !IsValidHash(valid) {
		t.Fatalf("expected valid hash %q", valid)
	}
	for _, bad := range []string{"", "abc", valid[:63], valid + "0", "../etc/passwd", "GGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGG"} {
		if IsValidHash(bad) {
			t.Fatalf("expected invalid hash %q", bad)
		}
	}
}

func TestLoadDirMissingAndValidPack(t *testing.T) {
	// Missing dir returns empty catalog without error.
	empty, err := LoadDir(filepath.Join(t.TempDir(), "does-not-exist"))
	if err != nil {
		t.Fatalf("missing dir should not error: %v", err)
	}
	if empty.ModelCount != 0 || empty.SchemaVersion != SchemaVersion {
		t.Fatalf("unexpected empty catalog: %+v", empty)
	}

	root := t.TempDir()
	packDir := filepath.Join(root, "vanilla")
	assetsDir := filepath.Join(packDir, "assets")
	if err := os.MkdirAll(assetsDir, 0o755); err != nil {
		t.Fatal(err)
	}

	glbBytes, glbHash := makeMinimalGlb(t, 42)
	if err := os.WriteFile(filepath.Join(assetsDir, glbHash+".glb"), glbBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	// Non-glTF corrupt file must be ignored.
	badBytes := []byte("NOT_A_GLTF_FILE_AT_ALL_0123456789")
	badSum := sha256.Sum256(badBytes)
	badHash := hex.EncodeToString(badSum[:])
	if err := os.WriteFile(filepath.Join(assetsDir, badHash+".glb"), badBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	catJSON := map[string]any{
		"schemaVersion": 1,
		"pack":          "vanilla",
		"models": []map[string]any{
			{
				"key":       `A3\Structures_F\House_01.p3d`,
				"glbHash":   glbHash,
				"triangles": 320,
				"sizeM":     []float64{10, 6, 8},
				"pivot":     "model-origin",
				"sourcePbo": "structures_f.pbo",
			},
			{
				"key":       "a3/structures_f/corrupt.p3d",
				"glbHash":   badHash,
				"triangles": 100,
				"sizeM":     []float64{5, 5, 5},
			},
			{
				"key":       "../traversal.p3d",
				"glbHash":   glbHash,
				"triangles": 100,
				"sizeM":     []float64{5, 5, 5},
			},
		},
	}
	raw, _ := json.Marshal(catJSON)
	if err := os.WriteFile(filepath.Join(packDir, "catalog.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	// Corrupt sibling pack must not prevent loading valid packs.
	badPack := filepath.Join(root, "broken")
	if err := os.MkdirAll(badPack, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(badPack, "catalog.json"), []byte("{not-json"), 0o644); err != nil {
		t.Fatal(err)
	}

	cat, err := LoadDir(root)
	if err != nil {
		t.Fatalf("LoadDir failed: %v", err)
	}
	if cat.PackCount != 1 || cat.ModelCount != 1 {
		t.Fatalf("expected 1 pack and 1 valid model, got packs=%d models=%d", cat.PackCount, cat.ModelCount)
	}
	m, ok := cat.Models["a3/structures_f/house_01.p3d"]
	if !ok || m.GlbHash != glbHash || m.Triangles != 320 {
		t.Fatalf("unexpected model entry: %+v", m)
	}
	if p, ok := cat.AssetPath(glbHash); !ok || filepath.Base(p) != glbHash+".glb" {
		t.Fatalf("expected valid AssetPath, got %q %v", p, ok)
	}
	if _, ok := cat.AssetPath(badHash); ok {
		t.Fatalf("corrupt non-glTF asset must not be served")
	}

	// ETag must be deterministic across reloads.
	cat2, err := LoadDir(root)
	if err != nil || cat.ETag() != cat2.ETag() {
		t.Fatalf("expected deterministic ETag: %q vs %q (err=%v)", cat.ETag(), cat2.ETag(), err)
	}
}
