package server

import (
	"log/slog"
	"net/http"
	"strings"

	"github.com/OCAP2/web/internal/buildings"
)

// WithBuildingsCatalog injects a preloaded building catalog into the handler.
func WithBuildingsCatalog(cat *buildings.Catalog) HandlerOption {
	return func(h *Handler) {
		h.buildingsCatalog = cat
	}
}

func loadBuildingsCatalog(cfg BuildingsConfig) *buildings.Catalog {
	cat, err := buildings.LoadDir(cfg.Dir)
	if err != nil {
		slog.Warn("failed to load building catalogs; falling back to empty catalog", "dir", cfg.Dir, "error", err)
		return buildings.EmptyCatalog()
	}
	if cat.ModelCount > 0 {
		slog.Info("loaded building catalog",
			"dir", cfg.Dir,
			"packs", cat.PackCount,
			"models", cat.ModelCount,
		)
	}
	return cat
}

// GetBuildingsCatalog returns the optional deduplicated building catalog metadata.
// When uninstalled, returns an empty schema-v1 catalog.
func (h *Handler) GetBuildingsCatalog(c ContextNoBody) (*buildings.Catalog, error) {
	cat := h.buildingsCatalog
	if cat == nil {
		cat = buildings.EmptyCatalog()
	}
	etag := cat.ETag()
	c.Response().Header().Set("ETag", etag)
	if h.setting.Auth.Mode == "public" {
		c.Response().Header().Set("Cache-Control", "public, max-age=300")
	} else {
		c.Response().Header().Set("Cache-Control", "private, no-store")
	}
	return cat, nil
}

// ServeBuildingAsset serves an approved building GLB by validated SHA-256 hash.
func (h *Handler) ServeBuildingAsset(w http.ResponseWriter, r *http.Request) {
	if h.buildingsCatalog == nil {
		http.NotFound(w, r)
		return
	}
	raw := strings.TrimSuffix(r.PathValue("hash"), ".glb")
	assetPath, ok := h.buildingsCatalog.AssetPath(raw)
	if !ok {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "model/gltf-binary")
	if h.setting.Auth.Mode == "public" {
		w.Header().Set("Cache-Control", "public, max-age=604800, immutable")
	} else {
		w.Header().Set("Cache-Control", "private, no-store")
	}
	http.ServeFile(w, r, assetPath)
}
