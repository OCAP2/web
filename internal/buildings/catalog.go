package buildings

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const (
	SchemaVersion  = 1
	MaxAssetBytes  = 12 * 1024 * 1024
	MaxCatalogSize = 16 * 1024 * 1024
)

// PublicModel is the compact metadata exposed to authenticated viewers.
// Local source PBO paths and operator license evidence stay outside the public API.
type PublicModel struct {
	Key       string     `json:"key"`
	GlbHash   string     `json:"glbHash"`
	Triangles int        `json:"triangles,omitempty"`
	SizeM     [3]float64 `json:"sizeM"`
	Pivot     string     `json:"pivot"`
}

// Catalog holds validated, deduplicated building model entries across optional packs.
type Catalog struct {
	SchemaVersion int                    `json:"schemaVersion"`
	PackCount     int                    `json:"packCount"`
	ModelCount    int                    `json:"modelCount"`
	Models        map[string]PublicModel `json:"models"`

	etag   string
	assets map[string]string
}

type rawCatalogFile struct {
	SchemaVersion int             `json:"schemaVersion"`
	Pack          string          `json:"pack"`
	Models        []rawModelEntry `json:"models"`
}

type rawModelEntry struct {
	Key       string     `json:"key"`
	GlbHash   string     `json:"glbHash"`
	Triangles int        `json:"triangles"`
	SizeM     [3]float64 `json:"sizeM"`
	Pivot     string     `json:"pivot"`
}

// EmptyCatalog returns an empty schema-v1 building catalog.
func EmptyCatalog() *Catalog {
	c := &Catalog{
		SchemaVersion: SchemaVersion,
		PackCount:     0,
		ModelCount:    0,
		Models:        map[string]PublicModel{},
		assets:        map[string]string{},
	}
	c.etag = computeETag(c.Models)
	return c
}

// ETag returns the deterministic quoted ETag for this catalog snapshot.
func (c *Catalog) ETag() string {
	if c == nil || c.etag == "" {
		return `"empty"`
	}
	return c.etag
}

// IsValidHash checks that hash is a lowercase 64-character hex SHA-256 digest.
func IsValidHash(hash string) bool {
	if len(hash) != 64 {
		return false
	}
	for i := 0; i < len(hash); i++ {
		ch := hash[i]
		if !((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f')) {
			return false
		}
	}
	return true
}

// AssetPath returns the verified filesystem path for a validated GLB hash.
func (c *Catalog) AssetPath(hash string) (string, bool) {
	if c == nil || !IsValidHash(hash) {
		return "", false
	}
	p, ok := c.assets[hash]
	return p, ok
}

// LoadDir scans an optional building-catalogs directory, validating every pack
// and GLB asset. Missing or corrupt packs never prevent server startup.
func LoadDir(dir string) (*Catalog, error) {
	cat := EmptyCatalog()
	if strings.TrimSpace(dir) == "" {
		return cat, nil
	}
	info, err := os.Stat(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return cat, nil
		}
		return cat, fmt.Errorf("stat building catalogs dir: %w", err)
	}
	if !info.IsDir() {
		return cat, fmt.Errorf("building catalogs path is not a directory: %s", dir)
	}

	var catalogFiles []string
	direct := filepath.Join(dir, "catalog.json")
	if st, err := os.Stat(direct); err == nil && !st.IsDir() {
		catalogFiles = append(catalogFiles, direct)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return cat, fmt.Errorf("read building catalogs dir: %w", err)
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		candidate := filepath.Join(dir, entry.Name(), "catalog.json")
		if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
			catalogFiles = append(catalogFiles, candidate)
		}
	}
	sort.Strings(catalogFiles)

	for _, filePath := range catalogFiles {
		packDir := filepath.Dir(filePath)
		loaded, err := loadPack(filePath, packDir, cat)
		if err != nil {
			slog.Warn("skipping invalid building catalog pack", "file", filePath, "error", err)
			continue
		}
		if loaded > 0 {
			cat.PackCount++
		}
	}

	cat.ModelCount = len(cat.Models)
	cat.etag = computeETag(cat.Models)
	return cat, nil
}

func loadPack(filePath, packDir string, dst *Catalog) (int, error) {
	st, err := os.Stat(filePath)
	if err != nil {
		return 0, err
	}
	if st.Size() > MaxCatalogSize {
		return 0, fmt.Errorf("catalog.json exceeds %d bytes", MaxCatalogSize)
	}
	rawBytes, err := os.ReadFile(filePath)
	if err != nil {
		return 0, err
	}
	var raw rawCatalogFile
	if err := json.Unmarshal(rawBytes, &raw); err != nil {
		return 0, fmt.Errorf("parse json: %w", err)
	}
	if raw.SchemaVersion != SchemaVersion {
		return 0, fmt.Errorf("unsupported schemaVersion %d", raw.SchemaVersion)
	}

	assetsRoot, err := filepath.Abs(filepath.Join(packDir, "assets"))
	if err != nil {
		return 0, err
	}

	added := 0
	for _, m := range raw.Models {
		key := normalizeKey(m.Key)
		if key == "" || !IsValidHash(m.GlbHash) {
			continue
		}
		if !validSize(m.SizeM) {
			continue
		}
		glbPath := filepath.Join(assetsRoot, m.GlbHash+".glb")
		absGlb, err := filepath.Abs(glbPath)
		if err != nil || !strings.HasPrefix(absGlb, assetsRoot+string(os.PathSeparator)) {
			continue
		}
		if !validateGlbFile(absGlb) {
			continue
		}
		pivot := m.Pivot
		if pivot == "" {
			pivot = "model-origin"
		}
		dst.Models[key] = PublicModel{
			Key:       key,
			GlbHash:   m.GlbHash,
			Triangles: m.Triangles,
			SizeM:     m.SizeM,
			Pivot:     pivot,
		}
		dst.assets[m.GlbHash] = absGlb
		added++
	}
	return added, nil
}

func normalizeKey(raw string) string {
	k := strings.TrimSpace(raw)
	k = strings.TrimLeft(k, "\\/")
	k = strings.ReplaceAll(k, "\\", "/")
	k = strings.ToLower(k)
	if strings.Contains(k, "..") {
		return ""
	}
	return k
}

func validSize(s [3]float64) bool {
	for _, v := range s {
		if math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 || v > 2000 {
			return false
		}
	}
	return true
}

func validateGlbFile(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil || info.IsDir() || info.Size() < 20 || info.Size() > MaxAssetBytes {
		return false
	}
	var header [4]byte
	if _, err := io.ReadFull(f, header[:]); err != nil {
		return false
	}
	return string(header[:]) == "glTF"
}

func computeETag(models map[string]PublicModel) string {
	keys := make([]string, 0, len(models))
	for k := range models {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	h := sha256.New()
	for _, k := range keys {
		m := models[k]
		_, _ = h.Write([]byte(k))
		_, _ = h.Write([]byte("="))
		_, _ = h.Write([]byte(m.GlbHash))
		_, _ = h.Write([]byte("\n"))
	}
	return `"` + hex.EncodeToString(h.Sum(nil))[:16] + `"`
}
