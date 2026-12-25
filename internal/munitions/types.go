// Package munitions loads, deduplicates, and resolves optional Arma 3 munitions
// catalogs used to improve explosion blast radius estimation and display names.
//
// Operators can drop one or more catalog exports or raw ClassDumper.VR dumps
// into the configured munitions-catalogs directory. OCAP reads all matching
// files, merges and deduplicates them by CfgAmmo classname, and writes the
// compiled catalog back into the directory as catalog.merged.json.
//
// When no catalog is installed or a munition has no match, callers fall back
// cleanly to recorded explosion fields and built-in category defaults.
package munitions

import (
	"math"
	"path"
	"slices"
	"strings"
)

const (
	// SchemaVersion is the format version of the slim OCAP munitions catalog.
	SchemaVersion = 1
	// MergedCatalogFilename is the deduplicated catalog written inside the
	// munitions-catalogs directory. It is ignored when globbing source files.
	MergedCatalogFilename = "catalog.merged.json"
)

// Category classifies a munition for blast-radius calculation and fallback defaults.
type Category string

const (
	CategoryUnknown       Category = ""
	CategoryGrenade       Category = "grenade"
	CategoryUGL           Category = "ugl"
	CategoryRocket        Category = "rocket"
	CategoryMissile       Category = "missile"
	CategoryMine          Category = "mine"
	CategoryExplosive     Category = "explosive"
	CategoryMortar        Category = "mortar"
	CategoryShell         Category = "shell"
	CategoryBomb          Category = "bomb"
	CategoryExplosiveAmmo Category = "explosive_ammo"
	CategoryNonExplosive  Category = "non_explosive"
)

// ACEFrag holds optional ACE3 fragmentation parameters from CfgAmmo.
type ACEFrag struct {
	Enabled int     `json:"enabled,omitempty"`
	Force   int     `json:"force,omitempty"`
	Skip    int     `json:"skip,omitempty"`
	Metal   float64 `json:"metal,omitempty"`
	Charge  float64 `json:"charge,omitempty"`
	GurneyC float64 `json:"gurneyC,omitempty"`
	GurneyK float64 `json:"gurneyK,omitempty"`
}

// IsEmpty reports whether no ACE fragmentation fields are populated.
func (f *ACEFrag) IsEmpty() bool {
	if f == nil {
		return true
	}
	return f.Enabled == 0 && f.Force == 0 && f.Skip == 0 &&
		f.Metal == 0 && f.Charge == 0 && f.GurneyC == 0 && f.GurneyK == 0
}

// Features advertises which optional catalog sections are enabled on the server.
type Features struct {
	Explosives bool `json:"explosives"`
	Ballistics bool `json:"ballistics"`
}

// Options controls which catalog sections are extracted, merged, and served.
type Options struct {
	IncludeExplosives bool
	IncludeBallistics bool
}

// DefaultOptions enables both explosive blast metadata and ballistic speeds.
func DefaultOptions() Options {
	return Options{
		IncludeExplosives: true,
		IncludeBallistics: true,
	}
}

// BallisticEntry holds deduplicated projectile velocity metadata for trajectory
// extrapolation, keyed canonically by CfgAmmo classname.
type BallisticEntry struct {
	Ammo            string             `json:"ammo"`
	DisplayName     string             `json:"displayName,omitempty"`
	DefaultMagazine string             `json:"defaultMagazine,omitempty"`
	InitSpeed       float64            `json:"initSpeed"`
	AirFriction     float64            `json:"airFriction,omitempty"`
	Caliber         float64            `json:"caliber,omitempty"`
	Subsonic        bool               `json:"subsonic,omitempty"`
	Simulation      string             `json:"simulation,omitempty"`
	Magazines       []string           `json:"magazines,omitempty"`
	Weapons         []string           `json:"weapons,omitempty"`
	Aliases         []string           `json:"aliases,omitempty"`
	MagazineSpeeds  map[string]float64 `json:"magazineSpeeds,omitempty"`
	WeaponSpeeds    map[string]float64 `json:"weaponSpeeds,omitempty"`
}

// EffectiveSpeed returns the muzzle velocity (m/s) for a specific weapon and
// magazine (matched by classname or normalized display name), applying
// per-magazine overrides and Arma 3 CfgWeapons initSpeed semantics (positive =
// fixed override, negative = multiplier).
func (b BallisticEntry) EffectiveSpeed(weapon, magazine string) float64 {
	speed := b.InitSpeed
	if mk := normalizeNameKey(magazine); mk != "" {
		if ms, ok := b.MagazineSpeeds[mk]; ok && ms > 0 {
			speed = ms
		}
	}
	if wk := normalizeNameKey(weapon); wk != "" {
		if ws, ok := b.WeaponSpeeds[wk]; ok && ws != 0 {
			if ws > 0 {
				return roundTenths(ws)
			}
			if speed > 0 {
				return roundTenths(speed * -ws)
			}
		}
	}
	return roundTenths(speed)
}

// Entry is one deduplicated munition keyed canonically by its CfgAmmo classname.
type Entry struct {
	Ammo                 string   `json:"ammo"`
	DisplayName          string   `json:"displayName,omitempty"`
	Aliases              []string `json:"aliases,omitempty"`
	Magazines            []string `json:"magazines,omitempty"`
	Icons                []string `json:"icons,omitempty"`
	Category             Category `json:"category,omitempty"`
	Simulation           string   `json:"simulation,omitempty"`
	Submunition          string   `json:"submunition,omitempty"`
	Hit                  float64  `json:"hit,omitempty"`
	IndirectHit          float64  `json:"indirectHit,omitempty"`
	IndirectHitRange     float64  `json:"indirectHitRange,omitempty"`
	Explosive            float64  `json:"explosive,omitempty"`
	Caliber              float64  `json:"caliber,omitempty"`
	InitSpeed            float64  `json:"initSpeed,omitempty"`
	AirFriction          float64  `json:"airFriction,omitempty"`
	MineTrigger          string   `json:"mineTrigger,omitempty"`
	DangerRadiusHit      float64  `json:"dangerRadiusHit,omitempty"`
	SuppressionRadiusHit float64  `json:"suppressionRadiusHit,omitempty"`
	ACEFrag              *ACEFrag `json:"aceFrag,omitempty"`
	Tags                 []string `json:"tags,omitempty"`
	Mod                  string   `json:"mod,omitempty"`
	ModDir               string   `json:"modDir,omitempty"`
	Addons               []string `json:"addons,omitempty"`
	CoreRadius           float64  `json:"coreRadius,omitempty"`
	BlastRadius          float64  `json:"blastRadius,omitempty"`
	FragRadius           float64  `json:"fragRadius,omitempty"`
}

// SourceFile records provenance for one input file merged into the catalog.
type SourceFile struct {
	File        string `json:"file"`
	Format      string `json:"format"`
	GameVersion string `json:"gameVersion,omitempty"`
	Language    string `json:"language,omitempty"`
	LoadedMods  int    `json:"loadedMods,omitempty"`
	Entries     int    `json:"entries"`
}

// Catalog is the slim, deduplicated munitions database served to the UI and
// persisted as catalog.merged.json in the munitions-catalogs folder.
type Catalog struct {
	SchemaVersion  int              `json:"schemaVersion"`
	GeneratedAt    string           `json:"generatedAt,omitempty"`
	Features       Features         `json:"features"`
	SourceCount    int              `json:"sourceCount"`
	MunitionCount  int              `json:"munitionCount"`
	BallisticCount int              `json:"ballisticCount"`
	Sources        []SourceFile     `json:"sources,omitempty"`
	Munitions      []Entry          `json:"munitions"`
	Ballistics     []BallisticEntry `json:"ballistics,omitempty"`

	// Runtime lookup indexes (not serialized).
	byAmmo            map[string]int
	byMagazine        map[string]int
	byName            map[string]int
	byIcon            map[string]int
	ballisticByAmmo   map[string]int
	ballisticByMag    map[string]int
	ballisticByWeapon map[string]int
	ballisticByAlias  map[string]int
}

// DefaultRadii holds conservative fallback core and effective blast radii (metres)
// used when no catalog entry supplies indirectHitRange.
type DefaultRadii struct {
	CoreRadius  float64
	BlastRadius float64
}

// CategoryDefaults maps each explosive category to baseline Arma 3 radii (metres).
// Values mirror standard vanilla CfgAmmo indirectHitRange and splash/frag zones.
var CategoryDefaults = map[Category]DefaultRadii{
	CategoryGrenade:       {CoreRadius: 6, BlastRadius: 15},
	CategoryUGL:           {CoreRadius: 6, BlastRadius: 15},
	CategoryRocket:        {CoreRadius: 5, BlastRadius: 13},
	CategoryMissile:       {CoreRadius: 8, BlastRadius: 20},
	CategoryMine:          {CoreRadius: 6, BlastRadius: 16},
	CategoryExplosive:     {CoreRadius: 6, BlastRadius: 20},
	CategoryMortar:        {CoreRadius: 16, BlastRadius: 38},
	CategoryShell:         {CoreRadius: 20, BlastRadius: 48},
	CategoryBomb:          {CoreRadius: 28, BlastRadius: 65},
	CategoryExplosiveAmmo: {CoreRadius: 4, BlastRadius: 10},
}

// EmptyCatalog returns a valid, indexed catalog with zero munitions.
func EmptyCatalog() *Catalog {
	return EmptyCatalogWithOptions(DefaultOptions())
}

// EmptyCatalogWithOptions returns an empty catalog advertising the configured features.
func EmptyCatalogWithOptions(opts Options) *Catalog {
	c := &Catalog{
		SchemaVersion: SchemaVersion,
		Features: Features{
			Explosives: opts.IncludeExplosives,
			Ballistics: opts.IncludeBallistics,
		},
		Munitions:  []Entry{},
		Ballistics: []BallisticEntry{},
	}
	c.BuildIndex()
	return c
}

// BuildIndex populates case-insensitive lookup maps for Resolve and ResolveBallistic.
func (c *Catalog) BuildIndex() {
	if c == nil {
		return
	}
	c.byAmmo = make(map[string]int, len(c.Munitions))
	c.byMagazine = make(map[string]int, len(c.Munitions))
	c.byName = make(map[string]int, len(c.Munitions)*2)
	c.byIcon = make(map[string]int, len(c.Munitions))

	for i := range c.Munitions {
		e := &c.Munitions[i]
		if key := strings.ToLower(strings.TrimSpace(e.Ammo)); key != "" {
			c.byAmmo[key] = i
		}
		for _, mag := range e.Magazines {
			if key := strings.ToLower(strings.TrimSpace(mag)); key != "" {
				if _, exists := c.byMagazine[key]; !exists {
					c.byMagazine[key] = i
				}
			}
		}
		if key := normalizeNameKey(e.DisplayName); key != "" {
			if _, exists := c.byName[key]; !exists {
				c.byName[key] = i
			}
		}
		for _, alias := range e.Aliases {
			if key := normalizeNameKey(alias); key != "" {
				if _, exists := c.byName[key]; !exists {
					c.byName[key] = i
				}
			}
		}
		for _, icon := range e.Icons {
			if key := normalizeIconName(icon); key != "" {
				if _, exists := c.byIcon[key]; !exists {
					c.byIcon[key] = i
				}
			}
		}
	}

	c.ballisticByAmmo = make(map[string]int, len(c.Ballistics))
	c.ballisticByMag = make(map[string]int, len(c.Ballistics)*2)
	c.ballisticByWeapon = make(map[string]int, len(c.Ballistics)*2)
	c.ballisticByAlias = make(map[string]int, len(c.Ballistics)*2)

	for i := range c.Ballistics {
		b := &c.Ballistics[i]
		if key := strings.ToLower(strings.TrimSpace(b.Ammo)); key != "" {
			c.ballisticByAmmo[key] = i
		}
		for _, mag := range b.Magazines {
			if key := strings.ToLower(strings.TrimSpace(mag)); key != "" {
				if _, exists := c.ballisticByMag[key]; !exists {
					c.ballisticByMag[key] = i
				}
			}
		}
		for _, weap := range b.Weapons {
			if key := strings.ToLower(strings.TrimSpace(weap)); key != "" {
				if _, exists := c.ballisticByWeapon[key]; !exists {
					c.ballisticByWeapon[key] = i
				}
			}
		}
		if key := normalizeNameKey(b.DisplayName); key != "" {
			if _, exists := c.ballisticByAlias[key]; !exists {
				c.ballisticByAlias[key] = i
			}
		}
		for _, alias := range b.Aliases {
			if key := normalizeNameKey(alias); key != "" {
				if _, exists := c.ballisticByAlias[key]; !exists {
					c.ballisticByAlias[key] = i
				}
			}
		}
	}
}

// ResolveBallistic looks up muzzle velocity and drag metadata by weapon,
// magazine, ammo classname, or display name.
func (c *Catalog) ResolveBallistic(weapon, magazine, ammo, displayName string) (*BallisticEntry, bool) {
	if c == nil || len(c.Ballistics) == 0 {
		return nil, false
	}
	if c.ballisticByAmmo == nil {
		c.BuildIndex()
	}
	if key := strings.ToLower(strings.TrimSpace(ammo)); key != "" {
		if idx, ok := c.ballisticByAmmo[key]; ok {
			return &c.Ballistics[idx], true
		}
	}
	if key := strings.ToLower(strings.TrimSpace(magazine)); key != "" {
		if idx, ok := c.ballisticByMag[key]; ok {
			return &c.Ballistics[idx], true
		}
		if idx, ok := c.ballisticByAlias[normalizeNameKey(magazine)]; ok {
			return &c.Ballistics[idx], true
		}
	}
	if key := strings.ToLower(strings.TrimSpace(weapon)); key != "" {
		if idx, ok := c.ballisticByWeapon[key]; ok {
			return &c.Ballistics[idx], true
		}
		if idx, ok := c.ballisticByAlias[normalizeNameKey(weapon)]; ok {
			return &c.Ballistics[idx], true
		}
	}
	if key := normalizeNameKey(displayName); key != "" {
		if idx, ok := c.ballisticByAlias[key]; ok {
			return &c.Ballistics[idx], true
		}
	}
	return nil, false
}

// EstimateAirFriction returns a conservative Arma 3 airFriction drag coefficient
// (negative m^-1) when a catalog dump did not include CfgAmmo.airFriction.
func EstimateAirFriction(initSpeed, caliber float64, sim string) float64 {
	simLower := strings.ToLower(strings.TrimSpace(sim))
	switch simLower {
	case "shotrocket", "shotmissile":
		return 0
	case "shotgrenade":
		return -0.001
	}
	if initSpeed <= 0 {
		return -0.001
	}
	if initSpeed <= 420 {
		return -0.0016
	}
	if caliber >= 1.6 || initSpeed >= 920 {
		return -0.00075
	}
	return -0.0011
}

// Resolve looks up a munition by ammo classname, magazine/display name, or
// marker icon filename (e.g. "magIcons/gear_m67_ca.paa").
func (c *Catalog) Resolve(ammo, displayOrMarkerText, icon string) (*Entry, bool) {
	if c == nil || len(c.Munitions) == 0 {
		return nil, false
	}
	if c.byAmmo == nil {
		c.BuildIndex()
	}
	if key := strings.ToLower(strings.TrimSpace(ammo)); key != "" {
		if idx, ok := c.byAmmo[key]; ok {
			return &c.Munitions[idx], true
		}
		if idx, ok := c.byMagazine[key]; ok {
			return &c.Munitions[idx], true
		}
	}
	if text := strings.TrimSpace(displayOrMarkerText); text != "" {
		// Try exact text first (ammo, magazine, or display name).
		lower := strings.ToLower(text)
		if idx, ok := c.byAmmo[lower]; ok {
			return &c.Munitions[idx], true
		}
		if idx, ok := c.byMagazine[lower]; ok {
			return &c.Munitions[idx], true
		}
		if idx, ok := c.byName[normalizeNameKey(text)]; ok {
			return &c.Munitions[idx], true
		}
		// Projectile markers often format labels as "<Weapon> - <Magazine>".
		if sep := strings.LastIndex(text, " - "); sep >= 0 {
			right := strings.TrimSpace(text[sep+3:])
			if right != "" {
				if idx, ok := c.byName[normalizeNameKey(right)]; ok {
					return &c.Munitions[idx], true
				}
				if idx, ok := c.byMagazine[strings.ToLower(right)]; ok {
					return &c.Munitions[idx], true
				}
			}
		}
	}
	if key := normalizeIconName(icon); key != "" {
		if idx, ok := c.byIcon[key]; ok {
			return &c.Munitions[idx], true
		}
	}
	return nil, false
}

// ComputeRadii calculates CoreRadius, BlastRadius, and optional FragRadius for
// a catalog entry using its CfgAmmo parameters, ACE fragmentation data, or
// category fallbacks. It updates the entry in place.
func ComputeRadii(e *Entry) {
	if e == nil {
		return
	}
	if e.Category == "" {
		e.Category = ClassifyEntry(*e)
	}
	if e.Category == CategoryNonExplosive {
		e.CoreRadius = 0
		e.BlastRadius = 0
		e.FragRadius = 0
		return
	}

	core := e.IndirectHitRange
	if core <= 0 {
		core = estimateCoreRadius(*e)
	}
	blast, frag := DeriveBlastRadii(core, e.IndirectHit, e.Explosive, e.Category, e.Tags, e.ACEFrag)
	e.CoreRadius = roundTenths(core)
	e.BlastRadius = roundTenths(blast)
	e.FragRadius = roundTenths(frag)
}

// DeriveBlastRadii computes the effective outer blast radius and optional
// fragmentation radius (metres) from core indirectHitRange, indirectHit power,
// explosive ratio, category, tags, and optional ACE3 fragmentation data.
//
// In Arma 3, indirectHitRange is the 100%-damage inner zone while splash
// falls off out to 4x indirectHitRange. The effective outer radius scales
// with damage power and tapers for already-large radii so ordnance reads
// accurately on the map without drowning out the surrounding terrain.
func DeriveBlastRadii(
	coreRadius, indirectHit, explosive float64,
	category Category,
	tags []string,
	frag *ACEFrag,
) (blastRadius, fragRadius float64) {
	if coreRadius <= 0 || math.IsNaN(coreRadius) || math.IsInf(coreRadius, 0) {
		return 0, 0
	}

	// Base splash multiplier from indirectHit power (Arma 3 splash reaches up to 4x).
	// Using sqrt(power / 2.5) estimates where splash drops near minor-injury levels,
	// clamped smoothly between 1.6x and 3.5x.
	mult := 2.0
	if indirectHit > 0 && !math.IsNaN(indirectHit) && !math.IsInf(indirectHit, 0) {
		mult = clamp(math.Sqrt(indirectHit/2.5), 1.6, 3.5)
	}

	// Taper the multiplier for already-large core radii (>20m) so 45m rockets or
	// heavy artillery shells expand proportionally without turning into 150m+ blobs.
	if coreRadius > 20 {
		taper := 20.0 / coreRadius
		mult = 1.35 + (mult-1.35)*clamp(taper, 0.25, 1.0)
	}

	// Shaped-charge HEAT warheads focus energy forward and have smaller lateral splash.
	if hasTag(tags, "heat") && !hasTag(tags, "hedp") && !hasTag(tags, "he") && !hasTag(tags, "frag") {
		mult = math.Min(mult, 2.0)
	}

	// Purely low-explosive kinetic/AP shells get a tighter splash envelope.
	if explosive > 0 && explosive < 0.35 && indirectHit < 15 {
		mult = math.Min(mult, 1.8)
	}

	blast := coreRadius * mult

	// Optional ACE3 fragmentation radius estimate when frag config is present.
	if frag != nil && frag.Skip == 0 && (frag.Enabled > 0 || frag.Force > 0) && frag.Metal > 0 && frag.Charge > 0 {
		// Compact Gurney-style energy proxy: scales gently with charge and casing mass,
		// bounded to realistic tactical shrapnel envelopes (10m..90m).
		est := 6.0 * math.Pow(frag.Charge, 0.28) * math.Pow(frag.Metal/100.0, 0.14)
		fragRadius = clamp(est, coreRadius*1.5, 90)
	} else if isFragCategory(category, tags) && indirectHit >= 5 {
		// Conservative fragmentation bump for grenades / UGL HE / frag rockets when
		// no explicit ACE frag fields were dumped.
		minOuter := coreRadius * 2.3
		if category == CategoryGrenade || category == CategoryUGL {
			minOuter = math.Max(minOuter, 15)
		}
		blast = math.Max(blast, minOuter)
	}

	if fragRadius > blast {
		blast = fragRadius
	}
	if blast < coreRadius {
		blast = coreRadius
	}
	return blast, fragRadius
}

func estimateCoreRadius(e Entry) float64 {
	def, ok := CategoryDefaults[e.Category]
	if !ok {
		if e.IndirectHit <= 0 && e.Explosive <= 0 {
			return 0
		}
		def = CategoryDefaults[CategoryExplosiveAmmo]
	}

	base := def.CoreRadius
	// Refine category baseline when indirectHit is known (e.g., magazine-only dumps).
	switch e.Category {
	case CategoryRocket:
		if hasTag(e.Tags, "thermobaric") {
			base = 12
		} else if hasTag(e.Tags, "frag") || hasTag(e.Tags, "he") {
			if e.IndirectHit >= 100 {
				base = 18
			} else {
				base = 10
			}
		} else if hasTag(e.Tags, "heat") || hasTag(e.Tags, "tandem") {
			base = 4
		}
	case CategoryExplosive:
		if e.IndirectHit >= 2000 {
			base = 10
		} else if e.IndirectHit >= 500 {
			base = 6
		}
	case CategoryShell:
		if e.IndirectHit >= 150 {
			base = 26
		} else if e.IndirectHit >= 40 {
			base = 14
		} else if e.IndirectHit > 0 && e.IndirectHit < 20 {
			base = 6
		}
	case CategoryBomb:
		if e.IndirectHit >= 800 {
			base = 35
		}
	case CategoryExplosiveAmmo:
		if e.IndirectHit >= 25 {
			base = 8
		} else if e.IndirectHit >= 10 {
			base = 5
		} else if e.IndirectHit > 0 {
			base = 3
		}
	}
	return base
}

// ClassifyEntry assigns a munition category from its simulation, tags, and naming.
func ClassifyEntry(e Entry) Category {
	sim := strings.ToLower(strings.TrimSpace(e.Simulation))
	cls := strings.ToLower(strings.TrimSpace(e.Ammo))
	name := strings.ToLower(strings.TrimSpace(e.DisplayName))
	combined := cls + " " + name + " " + strings.ToLower(strings.Join(e.Aliases, " "))

	// Explicit non-explosive simulations or smoke/flare/chemlight/stun/CM items.
	switch sim {
	case "shotsmoke", "shotsmokex", "shotilluminating", "shotnvgmarker", "shotcm", "laserdesignate":
		return CategoryNonExplosive
	}
	if e.IndirectHit <= 0 && e.IndirectHitRange <= 0 && e.Explosive <= 0 {
		if hasAnyTag(e.Tags, "smoke", "flare", "ir", "chemlight", "blank") ||
			containsAny(combined, "smoke", "flare", "chemlight", "ir strobe", "flashbang", "stun grenade", "m84", "marker", "lwircm", "chaff", "practice", "training", "dummy") {
			return CategoryNonExplosive
		}
		return CategoryNonExplosive
	}
	// Stun / flashbang / concussion non-lethal grenades often have small indirectHit.
	if containsAny(combined, "flashbang", "stun grenade", "m84", "m7a3", "cs gas", "tear gas", "smoke", "chemlight", "flare") &&
		!containsAny(combined, "he ", " he", "frag", "hedp", "heat", "thermobaric") &&
		e.Explosive < 0.2 {
		return CategoryNonExplosive
	}

	// Mines and placed explosives.
	if sim == "shotmine" || sim == "shotboundingmine" || sim == "shotdirectionalbomb" || e.MineTrigger != "" {
		if containsAny(combined, "satchel", "democharge", "demo_charge", "demolition", "c4", "m112", "m183", "breach", "pipebomb", "charge", "ied", "tnt", "explosive block", "explosive charge") &&
			!containsAny(combined, "mine", "claymore", "slam", "m18a1") {
			return CategoryExplosive
		}
		return CategoryMine
	}

	// Hand grenades.
	if sim == "shotgrenade" {
		return CategoryGrenade
	}

	// UGL / 40mm / VOG grenade launcher munitions.
	if hasTag(e.Tags, "ugl") || containsAny(combined, "40mm", "vog25", "vog-25", "vog_25", "gp25", "gp-25", "m203", "m320", "m433", "m406", "m381", "g_40mm", "ugl", "grenade_shell", "grenade round") {
		return CategoryUGL
	}

	// Bombs (aircraft dropped).
	if containsAny(combined, "gbu", "mk82", "mk84", "mk81", "fab_", "fab-", "kab_", "kab-", "cbu", "bomb", "bo_gbu", "bo_mk82", "bo_air") {
		return CategoryBomb
	}

	// Rockets and missiles.
	if sim == "shotrocket" {
		return CategoryRocket
	}
	if sim == "shotmissile" {
		if containsAny(combined, "hydra", "s-5", "s-8", "s5", "s8", "crv7", "ffar", "zuni", "rocket", "rpg", "law", "m72", "m136", "at4", "maaws", "carlgustav", "smaw", "panzerfaust") {
			return CategoryRocket
		}
		return CategoryMissile
	}

	// Mortars and artillery/cannon shells.
	if sim == "shotshell" || sim == "shotsubmunitions" || sim == "shotdeploy" {
		if containsAny(combined, "82mm", "81mm", "60mm", "120mm_mo", "mortar", "sh_82mm") {
			return CategoryMortar
		}
		if containsAny(combined, "155mm", "152mm", "122mm", "105mm", "125mm", "120mm", "100mm", "artillery", "howitzer", "sh_155", "sh_120", "sh_125") {
			return CategoryShell
		}
		if e.IndirectHitRange >= 12 || e.IndirectHit >= 60 {
			return CategoryShell
		}
		return CategoryExplosiveAmmo
	}

	// Explosive autocannon / rifle / machine-gun ammo (HE/APHE bullets with indirectHit or explosive > 0).
	if sim == "shotbullet" || sim == "shotspread" {
		return CategoryExplosiveAmmo
	}

	// Fallback by keywords when simulation is empty.
	switch {
	case containsAny(combined, "satchel", "demolition", "c4", "m112", "ied", "charge"):
		return CategoryExplosive
	case containsAny(combined, "mine", "claymore", "slam"):
		return CategoryMine
	case containsAny(combined, "grenade", "m67", "rgd", "rgn", "rgo", "f1"):
		return CategoryGrenade
	case containsAny(combined, "rocket", "rpg", "maaws", "m72", "m136", "hydra"):
		return CategoryRocket
	case containsAny(combined, "missile", "hellfire", "javelin", "tow", "atgm", "dagr", "9m113", "9m133"):
		return CategoryMissile
	case containsAny(combined, "mortar", "82mm", "81mm", "60mm"):
		return CategoryMortar
	case containsAny(combined, "155mm", "152mm", "122mm", "105mm", "shell"):
		return CategoryShell
	default:
		return CategoryExplosiveAmmo
	}
}

func isFragCategory(cat Category, tags []string) bool {
	if hasTag(tags, "frag") {
		return true
	}
	switch cat {
	case CategoryGrenade, CategoryUGL, CategoryMortar:
		return !hasTag(tags, "heat")
	case CategoryMine:
		return !hasTag(tags, "at")
	default:
		return false
	}
}

func hasTag(tags []string, want string) bool {
	return slices.Contains(tags, want)
}

func hasAnyTag(tags []string, wants ...string) bool {
	for _, t := range tags {
		for _, w := range wants {
			if t == w || strings.HasPrefix(t, w+":") {
				return true
			}
		}
	}
	return false
}

func containsAny(s string, subs ...string) bool {
	for _, sub := range subs {
		if strings.Contains(s, sub) {
			return true
		}
	}
	return false
}

func normalizeNameKey(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(strings.TrimSpace(s)), " "))
}

// normalizeIconName reduces "magIcons/gear_M67_CA.paa", "\a3\...\gear_M67_CA.paa",
// or "gear_m67_ca.png" to the bare lowercase stem "gear_m67_ca".
func normalizeIconName(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, "\\", "/")
	s = path.Base(s)
	s = strings.ToLower(s)
	for _, ext := range []string{".paa", ".png", ".jpg", ".svg"} {
		if strings.HasSuffix(s, ext) {
			s = strings.TrimSuffix(s, ext)
			break
		}
	}
	if s == "." || s == "/" || s == "" {
		return ""
	}
	return s
}

func clamp(v, lo, hi float64) float64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func roundTenths(v float64) float64 {
	if v <= 0 || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return math.Round(v*10) / 10
}
