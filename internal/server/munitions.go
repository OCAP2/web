package server

import (
	"errors"
	"log/slog"

	"github.com/OCAP2/web/internal/munitions"
)

// WithMunitionsCatalog injects a preloaded munitions catalog into the handler.
func WithMunitionsCatalog(cat *munitions.Catalog) HandlerOption {
	return func(h *Handler) {
		h.munitionsCatalog = cat
	}
}

func loadMunitionsCatalog(cfg MunitionsConfig) *munitions.Catalog {
	opts := munitions.Options{
		IncludeExplosives: cfg.Explosives,
		IncludeBallistics: cfg.Ballistics,
	}
	cat, err := munitions.LoadAndSyncDirWithOptions(cfg.Dir, opts)
	if err != nil {
		if cat != nil && errors.Is(err, munitions.ErrCacheWrite) {
			slog.Warn("loaded munitions catalog without updating merged cache", "dir", cfg.Dir, "error", err)
		} else {
			slog.Warn("failed to load munitions catalogs; falling back to defaults", "dir", cfg.Dir, "error", err)
			return munitions.EmptyCatalogWithOptions(opts)
		}
	}
	if cat.MunitionCount > 0 || cat.BallisticCount > 0 {
		slog.Info("loaded munitions catalog",
			"dir", cfg.Dir,
			"sources", cat.SourceCount,
			"explosives", cat.MunitionCount,
			"ballistics", cat.BallisticCount,
		)
	}
	return cat
}

// GetMunitions returns the optional deduplicated munitions catalog for blast
// radius resolution, display name enrichment, and ballistic velocity lookup.
// When no catalog files are installed, it returns an empty schema-v1 catalog.
func (h *Handler) GetMunitions(c ContextNoBody) (*munitions.Catalog, error) {
	if h.munitionsCatalog == nil {
		return munitions.EmptyCatalog(), nil
	}
	return h.munitionsCatalog, nil
}
