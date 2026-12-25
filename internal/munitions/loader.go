package munitions

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

var (
	dumpLineRE = regexp.MustCompile(`A3DUMP\|(\{.*\})\s*$`)
	dumpPartRE = regexp.MustCompile(`A3DUMP_PART\|(\d+)\|(\d+)\|(\d+)\|(.*)$`)
)

// ParseResult holds the raw extracted munition records and provenance from one input file.
type ParseResult struct {
	Source           SourceFile
	Records          []parsedRecord
	BallisticRecords []parsedBallisticRecord
	WeaponLinks      []weaponLink
}

type parsedRecord struct {
	entry     Entry
	fromAmmo  bool // true when originating from CfgAmmo (authoritative for ballistics/blast)
	isPrecomp bool // true when originating from an already-slim OCAP munitions catalog
}

type parsedBallisticRecord struct {
	entry           BallisticEntry
	fromAmmo        bool
	fromCatalog     bool
	defaultMagazine string
}

type weaponLink struct {
	classname   string
	displayName string
	magazines   []string
	initSpeed   float64
}

// ParseFile detects the format of path (slim OCAP JSON, ClassDumper.VR dump, or
// section-based catalog JSON; plain or gzipped) and extracts all munitions entries.
func ParseFile(path string) (*ParseResult, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return ParseReader(filepath.Base(path), f)
}

// ParseReader detects the format of r and extracts munitions records.
func ParseReader(name string, r io.Reader) (*ParseResult, error) {
	data, err := readPossiblyGzipped(r)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", name, err)
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return &ParseResult{Source: SourceFile{File: name, Format: "empty"}}, nil
	}

	// JSON document (slim catalog or section-based compatibility JSON).
	if trimmed[0] == '{' || trimmed[0] == '[' {
		if res, ok, err := tryParseJSON(name, trimmed); ok {
			return res, err
		}
	}

	// Raw ClassDumper.VR dump (.rpt, clipboard export, or JSONL with A3DUMP| markers).
	if bytes.Contains(data, []byte("A3DUMP|")) || bytes.Contains(data, []byte("A3DUMP_PART|")) {
		return parseDumpText(name, data)
	}

	// Plain JSONL dump without A3DUMP| prefix.
	if trimmed[0] == '{' {
		if res, ok, err := tryParseJSONLines(name, data); ok {
			return res, err
		}
	}

	return nil, fmt.Errorf("unsupported munitions catalog format in %s", name)
}

func readPossiblyGzipped(r io.Reader) ([]byte, error) {
	br := bufio.NewReader(r)
	magic, err := br.Peek(2)
	if err == nil && len(magic) == 2 && magic[0] == 0x1f && magic[1] == 0x8b {
		gz, err := gzip.NewReader(br)
		if err != nil {
			return nil, err
		}
		defer gz.Close()
		return io.ReadAll(gz)
	}
	return io.ReadAll(br)
}

func tryParseJSON(name string, data []byte) (*ParseResult, bool, error) {
	// Bare array of slim entries.
	if data[0] == '[' {
		var entries []Entry
		if err := json.Unmarshal(data, &entries); err != nil {
			return nil, true, fmt.Errorf("parse %s: %w", name, err)
		}
		records := make([]parsedRecord, 0, len(entries))
		for _, e := range entries {
			if strings.TrimSpace(e.Ammo) == "" {
				continue
			}
			records = append(records, parsedRecord{entry: e, fromAmmo: true, isPrecomp: true})
		}
		return &ParseResult{
			Source:  SourceFile{File: name, Format: "ocap-munitions-json", Entries: len(records)},
			Records: records,
		}, true, nil
	}

	var top map[string]json.RawMessage
	if err := json.Unmarshal(data, &top); err != nil {
		// Might be JSONL (multiple JSON objects separated by newlines).
		return nil, false, nil
	}

	// 1. Native slim OCAP munitions catalog.
	_, hasMunitions := top["munitions"]
	_, hasBallistics := top["ballistics"]
	if hasMunitions || hasBallistics {
		var cat Catalog
		if err := json.Unmarshal(data, &cat); err != nil {
			return nil, true, fmt.Errorf("parse %s: %w", name, err)
		}
		records := make([]parsedRecord, 0, len(cat.Munitions))
		for _, e := range cat.Munitions {
			if strings.TrimSpace(e.Ammo) == "" {
				continue
			}
			records = append(records, parsedRecord{entry: e, fromAmmo: true, isPrecomp: true})
		}
		ballistics := make([]parsedBallisticRecord, 0, len(cat.Ballistics))
		for _, b := range cat.Ballistics {
			if strings.TrimSpace(b.Ammo) == "" || b.InitSpeed <= 0 {
				continue
			}
			ballistics = append(ballistics, parsedBallisticRecord{
				entry:           b,
				fromAmmo:        true,
				fromCatalog:     true,
				defaultMagazine: strings.ToLower(strings.TrimSpace(b.DefaultMagazine)),
			})
		}
		src := SourceFile{File: name, Format: "ocap-munitions-json", Entries: len(records) + len(ballistics)}
		if len(cat.Sources) == 1 {
			src.GameVersion = cat.Sources[0].GameVersion
			src.Language = cat.Sources[0].Language
			src.LoadedMods = cat.Sources[0].LoadedMods
		}
		return &ParseResult{Source: src, Records: records, BallisticRecords: ballistics}, true, nil
	}

	// 2. Compatibility layer for section-based Arma 3 class catalogs
	// (e.g. mission_assets.ammo, arsenal.magazines_and_ordnance.*, and arsenal.weapons.*).
	var records []parsedRecord
	var ballistics []parsedBallisticRecord
	var weaponLinks []weaponLink
	matchedCompat := false

	if rawAssets, ok := top["mission_assets"]; ok {
		var assets map[string]json.RawMessage
		if err := json.Unmarshal(rawAssets, &assets); err == nil {
			matchedCompat = true
			if rawAmmo, hasAmmo := assets["ammo"]; hasAmmo {
				var rows []rawDumpEntry
				if err := json.Unmarshal(rawAmmo, &rows); err != nil {
					return nil, true, fmt.Errorf("parse %s mission_assets.ammo: %w", name, err)
				}
				for _, row := range rows {
					row.SourceConfig = "CfgAmmo"
					if rec, keep := convertDumpEntry(row); keep {
						records = append(records, rec)
					}
					if brec, keep := convertBallisticEntry(row); keep {
						ballistics = append(ballistics, brec)
					}
				}
			}
		}
	}

	if rawArsenal, ok := top["arsenal"]; ok {
		var arsenal map[string]json.RawMessage
		if err := json.Unmarshal(rawArsenal, &arsenal); err == nil {
			if rawOrd, hasOrd := arsenal["magazines_and_ordnance"]; hasOrd {
				matchedCompat = true
				var buckets map[string][]rawDumpEntry
				if err := json.Unmarshal(rawOrd, &buckets); err != nil {
					return nil, true, fmt.Errorf("parse %s magazines_and_ordnance: %w", name, err)
				}
				for bucketName, rows := range buckets {
					for _, row := range rows {
						row.SourceConfig = "CfgMagazines"
						if row.ItemSubcategory == "" {
							row.ItemSubcategory = bucketToSubcategory(bucketName)
						}
						if rec, keep := convertDumpEntry(row); keep {
							records = append(records, rec)
						}
						if brec, keep := convertBallisticEntry(row); keep {
							ballistics = append(ballistics, brec)
						}
					}
				}
			}
			if rawWeapons, hasWeapons := arsenal["weapons"]; hasWeapons {
				matchedCompat = true
				var buckets map[string][]rawDumpEntry
				if err := json.Unmarshal(rawWeapons, &buckets); err != nil {
					return nil, true, fmt.Errorf("parse %s weapons: %w", name, err)
				}
				for _, rows := range buckets {
					for _, row := range rows {
						if link, keep := convertWeaponLink(row); keep {
							weaponLinks = append(weaponLinks, link)
						}
					}
				}
			}
		}
	}

	if matchedCompat {
		src := SourceFile{File: name, Format: "arma-catalog-section", Entries: len(records) + len(ballistics) + len(weaponLinks)}
		if rawMeta, ok := top["metadata"]; ok {
			populateCompatMeta(&src, rawMeta)
		}
		return &ParseResult{Source: src, Records: records, BallisticRecords: ballistics, WeaponLinks: weaponLinks}, true, nil
	}

	// 3. Single dump record JSON object.
	if _, ok := top["record_type"]; ok {
		res, err := parseDumpJSONLines(name, [][]byte{data})
		return res, true, err
	}

	return nil, true, fmt.Errorf("JSON file %s does not contain munitions data", name)
}

func tryParseJSONLines(name string, data []byte) (*ParseResult, bool, error) {
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	var lines [][]byte
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		if line[0] != '{' {
			return nil, false, nil
		}
		cp := make([]byte, len(line))
		copy(cp, line)
		lines = append(lines, cp)
	}
	if err := scanner.Err(); err != nil {
		return nil, true, err
	}
	if len(lines) == 0 {
		return nil, false, nil
	}
	res, err := parseDumpJSONLines(name, lines)
	return res, true, err
}

func parseDumpText(name string, data []byte) (*ParseResult, error) {
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 0, 64*1024), 8*1024*1024)

	type partBuf struct {
		total int
		parts map[int]string
	}
	partBuffers := make(map[int]*partBuf)
	var jsonLines [][]byte

	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r\n")
		if m := dumpLineRE.FindStringSubmatch(line); m != nil {
			jsonLines = append(jsonLines, []byte(m[1]))
			continue
		}
		if m := dumpPartRE.FindStringSubmatch(line); m != nil {
			recID, err1 := strconv.Atoi(m[1])
			idx, err2 := strconv.Atoi(m[2])
			total, err3 := strconv.Atoi(m[3])
			if err1 != nil || err2 != nil || err3 != nil || total <= 0 || idx < 0 || idx >= total {
				continue
			}
			buf := partBuffers[recID]
			if buf == nil || buf.total != total {
				buf = &partBuf{total: total, parts: make(map[int]string, total)}
				partBuffers[recID] = buf
			}
			buf.parts[idx] = m[4]
			if len(buf.parts) == total {
				var sb strings.Builder
				for i := 0; i < total; i++ {
					sb.WriteString(buf.parts[i])
				}
				delete(partBuffers, recID)
				jsonLines = append(jsonLines, []byte(sb.String()))
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("scan %s: %w", name, err)
	}
	return parseDumpJSONLines(name, jsonLines)
}

type rawDumpEntry struct {
	RecordType           string            `json:"record_type"`
	SourceConfig         string            `json:"source_config"`
	Classname            string            `json:"classname"`
	DisplayName          string            `json:"display_name"`
	DisplayNames         map[string]string `json:"display_names"`
	Mod                  string            `json:"mod"`
	ModName              string            `json:"mod_name"`
	ModDir               string            `json:"mod_dir"`
	Addons               []string          `json:"addons"`
	ItemSubcategory      string            `json:"item_subcategory"`
	Ammo                 string            `json:"ammo"`
	DefaultMagazine      string            `json:"default_magazine"`
	Picture              string            `json:"picture"`
	AmmoSim              string            `json:"ammo_sim"`
	Submunition          string            `json:"submunition"`
	AmmoHit              float64           `json:"ammo_hit"`
	AmmoIndirectHit      float64           `json:"ammo_indirect_hit"`
	AmmoIndirectRange    float64           `json:"ammo_indirect_range"`
	AmmoExplosive        float64           `json:"ammo_explosive"`
	AmmoCaliber          float64           `json:"ammo_caliber"`
	AmmoColor            string            `json:"ammo_color"`
	InitSpeed            float64           `json:"init_speed"`
	TypicalSpeed         float64           `json:"typical_speed"`
	AirFriction          float64           `json:"air_friction"`
	Magazines            []string          `json:"magazines"`
	MineTrigger          string            `json:"mine_trigger"`
	DangerRadiusHit      float64           `json:"danger_radius_hit"`
	SuppressionRadiusHit float64           `json:"suppression_radius_hit"`
	ACEFrag              *rawACEFrag       `json:"ace_frag"`
	AmmoTags             []string          `json:"ammo_tags"`
	// Meta fields
	GameVersion string   `json:"game_version"`
	Language    string   `json:"language"`
	LoadedMods  []string `json:"loaded_mods"`
}

type rawACEFrag struct {
	Enabled int     `json:"enabled"`
	Force   int     `json:"force"`
	Skip    int     `json:"skip"`
	Metal   float64 `json:"metal"`
	Charge  float64 `json:"charge"`
	GurneyC float64 `json:"gurney_c"`
	GurneyK float64 `json:"gurney_k"`
}

func parseDumpJSONLines(name string, lines [][]byte) (*ParseResult, error) {
	src := SourceFile{File: name, Format: "classdumper-dump"}
	var records []parsedRecord
	var ballistics []parsedBallisticRecord
	var weaponLinks []weaponLink

	for _, line := range lines {
		var row rawDumpEntry
		if err := json.Unmarshal(line, &row); err != nil {
			continue
		}
		switch row.RecordType {
		case "meta":
			if row.GameVersion != "" {
				src.GameVersion = row.GameVersion
			}
			if row.Language != "" {
				src.Language = row.Language
			}
			if len(row.LoadedMods) > 0 {
				src.LoadedMods = len(row.LoadedMods)
			}
		case "entry", "":
			switch row.SourceConfig {
			case "CfgAmmo", "CfgMagazines":
				if rec, keep := convertDumpEntry(row); keep {
					records = append(records, rec)
				}
				if brec, keep := convertBallisticEntry(row); keep {
					ballistics = append(ballistics, brec)
				}
			case "CfgWeapons":
				if link, keep := convertWeaponLink(row); keep {
					weaponLinks = append(weaponLinks, link)
				}
			}
		}
	}
	src.Entries = len(records) + len(ballistics) + len(weaponLinks)
	return &ParseResult{
		Source:           src,
		Records:          records,
		BallisticRecords: ballistics,
		WeaponLinks:      weaponLinks,
	}, nil
}

func convertBallisticEntry(row rawDumpEntry) (parsedBallisticRecord, bool) {
	isAmmo := row.SourceConfig == "CfgAmmo"
	ammoClass := strings.TrimSpace(row.Classname)
	if !isAmmo {
		ammoClass = strings.TrimSpace(row.Ammo)
	}
	if ammoClass == "" {
		return parsedBallisticRecord{}, false
	}

	speed := row.InitSpeed
	if speed <= 0 {
		speed = row.TypicalSpeed
	}
	if speed <= 0 {
		return parsedBallisticRecord{}, false
	}

	simLower := strings.ToLower(strings.TrimSpace(row.AmmoSim))
	switch simLower {
	case "shotsmoke", "shotsmokex", "shotilluminating", "shotnvgmarker", "shotcm", "laserdesignate", "shotmine", "shotboundingmine", "shotdirectionalbomb":
		return parsedBallisticRecord{}, false
	}

	b := BallisticEntry{
		Ammo:        ammoClass,
		DisplayName: strings.TrimSpace(row.DisplayName),
		InitSpeed:   roundTenths(speed),
		AirFriction: row.AirFriction,
		Caliber:     row.AmmoCaliber,
		Subsonic:    speed > 0 && speed <= 360,
		Simulation:  strings.TrimSpace(row.AmmoSim),
	}
	var defaultMag string
	if isAmmo {
		if mag := strings.TrimSpace(row.DefaultMagazine); mag != "" {
			b.Magazines = []string{mag}
			defaultMag = strings.ToLower(mag)
		}
	} else {
		if mag := strings.TrimSpace(row.Classname); mag != "" {
			b.Magazines = []string{mag}
			if row.InitSpeed > 0 {
				rounded := roundTenths(row.InitSpeed)
				b.MagazineSpeeds = map[string]float64{
					strings.ToLower(mag): rounded,
				}
				if dn := normalizeNameKey(b.DisplayName); dn != "" {
					b.MagazineSpeeds[dn] = rounded
				}
			}
		}
	}
	return parsedBallisticRecord{entry: b, fromAmmo: isAmmo, defaultMagazine: defaultMag}, true
}

func convertWeaponLink(row rawDumpEntry) (weaponLink, bool) {
	cls := strings.TrimSpace(row.Classname)
	mags := dedupeStringSlicePreserveOrder(row.Magazines)
	if cls == "" || len(mags) == 0 {
		return weaponLink{}, false
	}
	return weaponLink{
		classname:   cls,
		displayName: strings.TrimSpace(row.DisplayName),
		magazines:   mags,
		initSpeed:   row.InitSpeed,
	}, true
}

func convertDumpEntry(row rawDumpEntry) (parsedRecord, bool) {
	isAmmo := row.SourceConfig == "CfgAmmo"
	ammoClass := strings.TrimSpace(row.Classname)
	if !isAmmo {
		ammoClass = strings.TrimSpace(row.Ammo)
	}
	if ammoClass == "" {
		return parsedRecord{}, false
	}

	simLower := strings.ToLower(strings.TrimSpace(row.AmmoSim))
	isExplosive := row.AmmoExplosive > 0 || row.AmmoIndirectHit > 0 || row.AmmoIndirectRange > 0 || row.MineTrigger != "" ||
		isOrdnanceSimulation(simLower)
	isOrdnanceNonExplosive := isNonExplosiveOrdnance(simLower, row)

	// Skip pure kinetic non-explosive bullets/pellets so the catalog stays slim.
	if !isExplosive && !isOrdnanceNonExplosive {
		return parsedRecord{}, false
	}

	modName := strings.TrimSpace(row.ModName)
	if modName == "" {
		modName = strings.TrimSpace(row.Mod)
	}

	e := Entry{
		Ammo:                 ammoClass,
		DisplayName:          strings.TrimSpace(row.DisplayName),
		Simulation:           strings.TrimSpace(row.AmmoSim),
		Submunition:          strings.TrimSpace(row.Submunition),
		Hit:                  row.AmmoHit,
		IndirectHit:          row.AmmoIndirectHit,
		IndirectHitRange:     row.AmmoIndirectRange,
		Explosive:            row.AmmoExplosive,
		Caliber:              row.AmmoCaliber,
		InitSpeed:            pickPositive(row.InitSpeed, row.TypicalSpeed, false),
		AirFriction:          row.AirFriction,
		MineTrigger:          strings.TrimSpace(row.MineTrigger),
		DangerRadiusHit:      row.DangerRadiusHit,
		SuppressionRadiusHit: row.SuppressionRadiusHit,
		Mod:                  modName,
		ModDir:               normalizeModDir(row.ModDir),
		Addons:               cleanStringSlice(row.Addons),
	}

	if row.ACEFrag != nil {
		af := &ACEFrag{
			Enabled: row.ACEFrag.Enabled,
			Force:   row.ACEFrag.Force,
			Skip:    row.ACEFrag.Skip,
			Metal:   row.ACEFrag.Metal,
			Charge:  row.ACEFrag.Charge,
			GurneyC: row.ACEFrag.GurneyC,
			GurneyK: row.ACEFrag.GurneyK,
		}
		if !af.IsEmpty() {
			e.ACEFrag = af
		}
	}

	// Collect display name aliases (including localized variants).
	var aliases []string
	if en, ok := row.DisplayNames["en"]; ok && strings.TrimSpace(en) != "" {
		if e.DisplayName == "" {
			e.DisplayName = strings.TrimSpace(en)
		}
		aliases = append(aliases, strings.TrimSpace(en))
	}
	for _, val := range row.DisplayNames {
		if trimmed := strings.TrimSpace(val); trimmed != "" {
			aliases = append(aliases, trimmed)
		}
	}
	e.Aliases = cleanStringSlice(aliases)

	if isAmmo {
		if mag := strings.TrimSpace(row.DefaultMagazine); mag != "" {
			e.Magazines = []string{mag}
		}
	} else {
		if mag := strings.TrimSpace(row.Classname); mag != "" {
			e.Magazines = []string{mag}
		}
	}

	if icon := normalizeIconName(row.Picture); icon != "" {
		e.Icons = []string{icon}
	}

	e.Tags = deriveEntryTags(row, e)
	e.Category = ClassifyEntry(e)

	return parsedRecord{entry: e, fromAmmo: isAmmo}, true
}

func isOrdnanceSimulation(simLower string) bool {
	switch simLower {
	case "shotgrenade", "shotrocket", "shotmissile", "shotshell", "shotmine",
		"shotboundingmine", "shotdirectionalbomb", "shotsubmunitions", "shotdeploy":
		return true
	default:
		return false
	}
}

func isNonExplosiveOrdnance(simLower string, row rawDumpEntry) bool {
	switch simLower {
	case "shotsmoke", "shotsmokex", "shotilluminating", "shotnvgmarker", "shotcm", "laserdesignate":
		return true
	}
	subcat := strings.ToLower(strings.TrimSpace(row.ItemSubcategory))
	return subcat == "smokeshell" || subcat == "flare" || subcat == "grenade" ||
		subcat == "mine" || subcat == "minebounding" || subcat == "minedirectional"
}

func deriveEntryTags(row rawDumpEntry, e Entry) []string {
	tags := make([]string, 0, len(row.AmmoTags)+4)
	for _, t := range row.AmmoTags {
		if trimmed := strings.ToLower(strings.TrimSpace(t)); trimmed != "" {
			tags = append(tags, trimmed)
		}
	}

	sim := strings.ToLower(e.Simulation)
	combined := strings.ToLower(e.Ammo + " " + row.Classname + " " + e.DisplayName)
	subcat := strings.ToLower(strings.TrimSpace(row.ItemSubcategory))
	color := strings.ToLower(strings.TrimSpace(row.AmmoColor))

	if color == "ir" || strings.Contains(sim, "nvg") {
		tags = append(tags, "ir")
	} else if strings.Contains(sim, "smoke") || subcat == "smokeshell" {
		tags = append(tags, "smoke")
	} else if strings.Contains(sim, "illuminat") || subcat == "flare" {
		tags = append(tags, "flare")
	}

	if e.Explosive >= 0.4 || e.IndirectHit >= 5 || e.IndirectHitRange >= 2 {
		switch {
		case strings.Contains(combined, "thermobaric") || strings.Contains(combined, "tbg"):
			tags = append(tags, "thermobaric")
		case strings.Contains(combined, "hedp"):
			tags = append(tags, "hedp")
		case strings.Contains(combined, "tandem"):
			tags = append(tags, "tandem")
		case strings.Contains(combined, "heat"):
			tags = append(tags, "heat")
		case strings.Contains(combined, "frag") || strings.Contains(combined, "og7") || strings.Contains(combined, "og-7") || strings.Contains(combined, "m67") || strings.Contains(combined, "rgd") || strings.Contains(combined, "rgn") || strings.Contains(combined, "rgo"):
			tags = append(tags, "frag")
		default:
			tags = append(tags, "he")
		}
	}

	if e.Submunition != "" {
		tags = append(tags, "submunition")
	}
	if containsAny(combined, "40mm", "vog25", "vog-25", "gp25", "1rnd_he", "3rnd_he", "ugl", "grenade_shell") {
		tags = append(tags, "ugl")
	}
	if containsAny(combined, "atmine", "at_mine", "anti-tank", "antitank", "tm62", "tm-62", "m15_at") {
		tags = append(tags, "at")
	}
	return cleanStringSlice(tags)
}

func bucketToSubcategory(bucket string) string {
	switch strings.ToLower(strings.TrimSpace(bucket)) {
	case "grenades":
		return "Grenade"
	case "mines_and_explosives":
		return "Mine"
	default:
		return ""
	}
}

func populateCompatMeta(src *SourceFile, rawMeta json.RawMessage) {
	var meta struct {
		SourceDumps []struct {
			GameVersion     string `json:"game_version"`
			Language        string `json:"language"`
			LoadedModsCount int    `json:"loaded_mods_count"`
		} `json:"source_dumps"`
	}
	if err := json.Unmarshal(rawMeta, &meta); err != nil || len(meta.SourceDumps) == 0 {
		return
	}
	src.GameVersion = meta.SourceDumps[0].GameVersion
	src.Language = meta.SourceDumps[0].Language
	src.LoadedMods = meta.SourceDumps[0].LoadedModsCount
}

// Merge deduplicates records across all parsed inputs using DefaultOptions
// (both explosives and ballistics enabled).
func Merge(results []*ParseResult) *Catalog {
	return MergeWithOptions(results, DefaultOptions())
}

// MergeWithOptions deduplicates records across all parsed inputs according to
// opts (allowing explosive blast metadata and/or ballistic speeds to be enabled
// independently), computes derived radii/drag, and returns a sorted, indexed Catalog.
func MergeWithOptions(results []*ParseResult, opts Options) *Catalog {
	type acc struct {
		entry   Entry
		hasAmmo bool
	}
	type bAcc struct {
		entry         BallisticEntry
		hasAmmo       bool
		catalogSpeed  float64
		defaultMag    string
		ammoSpeed     float64
		firstMagSpeed float64
	}

	merged := make(map[string]*acc)
	mergedBallistics := make(map[string]*bAcc)
	var weaponLinks []weaponLink
	sources := make([]SourceFile, 0, len(results))

	for _, res := range results {
		if res == nil {
			continue
		}
		sources = append(sources, res.Source)
		if opts.IncludeExplosives {
			for _, rec := range res.Records {
				key := strings.ToLower(strings.TrimSpace(rec.entry.Ammo))
				if key == "" {
					continue
				}
				existing := merged[key]
				if existing == nil {
					cp := cloneEntry(rec.entry)
					merged[key] = &acc{entry: cp, hasAmmo: rec.fromAmmo}
					continue
				}
				mergeEntry(&existing.entry, existing.hasAmmo, rec.entry, rec.fromAmmo)
				if rec.fromAmmo {
					existing.hasAmmo = true
				}
			}
		}
		if opts.IncludeBallistics {
			for _, brec := range res.BallisticRecords {
				key := strings.ToLower(strings.TrimSpace(brec.entry.Ammo))
				if key == "" || brec.entry.InitSpeed <= 0 {
					continue
				}
				existing := mergedBallistics[key]
				if existing == nil {
					cp := cloneBallisticEntry(brec.entry)
					item := &bAcc{
						entry:      cp,
						hasAmmo:    brec.fromAmmo,
						defaultMag: brec.defaultMagazine,
					}
					if brec.fromCatalog {
						item.catalogSpeed = brec.entry.InitSpeed
					}
					if brec.fromAmmo {
						item.ammoSpeed = brec.entry.InitSpeed
					} else {
						item.firstMagSpeed = brec.entry.InitSpeed
					}
					mergedBallistics[key] = item
					continue
				}
				mergeBallisticEntry(&existing.entry, existing.hasAmmo, brec.entry, brec.fromAmmo)
				if brec.fromAmmo {
					existing.hasAmmo = true
					if brec.fromCatalog && brec.entry.InitSpeed > existing.catalogSpeed {
						existing.catalogSpeed = brec.entry.InitSpeed
					}
					if existing.ammoSpeed <= 0 {
						existing.ammoSpeed = brec.entry.InitSpeed
					}
					if existing.defaultMag == "" && brec.defaultMagazine != "" {
						existing.defaultMag = brec.defaultMagazine
					}
				} else if existing.firstMagSpeed <= 0 {
					existing.firstMagSpeed = brec.entry.InitSpeed
				}
			}
			weaponLinks = append(weaponLinks, res.WeaponLinks...)
		}
	}

	entries := make([]Entry, 0, len(merged))
	for _, item := range merged {
		e := item.entry
		e.Aliases = filterOutAlias(e.Aliases, e.DisplayName)
		e.Magazines = cleanStringSlice(e.Magazines)
		e.Icons = cleanStringSlice(e.Icons)
		e.Addons = cleanStringSlice(e.Addons)
		e.Tags = cleanStringSlice(e.Tags)
		e.Category = ClassifyEntry(e)
		ComputeRadii(&e)
		entries = append(entries, e)
	}

	sort.Slice(entries, func(i, j int) bool {
		return strings.ToLower(entries[i].Ammo) < strings.ToLower(entries[j].Ammo)
	})

	// Link CfgWeapons classnames and display names to the primary compatible
	// ballistic ammo entry so playback can resolve speed directly from player
	// weapon loadouts or hit/kill event weapon names.
	if opts.IncludeBallistics && len(weaponLinks) > 0 && len(mergedBallistics) > 0 {
		magToAmmoKey := make(map[string]string, len(mergedBallistics)*2)
		for ammoKey, item := range mergedBallistics {
			for _, mag := range item.entry.Magazines {
				mk := strings.ToLower(strings.TrimSpace(mag))
				if mk != "" {
					if _, exists := magToAmmoKey[mk]; !exists {
						magToAmmoKey[mk] = ammoKey
					}
				}
			}
		}
		for _, wl := range weaponLinks {
			wk := normalizeNameKey(wl.classname)
			wdk := normalizeNameKey(wl.displayName)
			// Guard against legacy or third-party dumps that include secondary UGL
			// grenade magazines alongside a rifle's primary bullet magazines: if a
			// weapon lists any shotBullet ammo, skip shotGrenade entries while
			// keeping standalone grenade launchers intact.
			hasBullet := false
			for _, mag := range wl.magazines {
				if ammoKey, ok := magToAmmoKey[strings.ToLower(mag)]; ok {
					if strings.EqualFold(mergedBallistics[ammoKey].entry.Simulation, "shotBullet") {
						hasBullet = true
						break
					}
				}
			}
			seenAmmo := make(map[string]struct{})
			for _, mag := range wl.magazines {
				ammoKey, ok := magToAmmoKey[strings.ToLower(mag)]
				if !ok {
					continue
				}
				if hasBullet && strings.EqualFold(mergedBallistics[ammoKey].entry.Simulation, "shotGrenade") {
					continue
				}
				if _, already := seenAmmo[ammoKey]; already {
					continue
				}
				seenAmmo[ammoKey] = struct{}{}
				target := mergedBallistics[ammoKey]
				target.entry.Weapons = append(target.entry.Weapons, wl.classname)
				if wl.displayName != "" {
					target.entry.Aliases = append(target.entry.Aliases, wl.displayName)
				}
				if wl.initSpeed != 0 {
					rounded := math.Round(wl.initSpeed*1000) / 1000
					if target.entry.WeaponSpeeds == nil {
						target.entry.WeaponSpeeds = make(map[string]float64)
					}
					if wk != "" {
						target.entry.WeaponSpeeds[wk] = rounded
					}
					if wdk != "" {
						if _, exists := target.entry.WeaponSpeeds[wdk]; !exists {
							target.entry.WeaponSpeeds[wdk] = rounded
						}
					}
				}
			}
		}
	}

	ballistics := make([]BallisticEntry, 0, len(mergedBallistics))
	for _, item := range mergedBallistics {
		b := item.entry
		b.DefaultMagazine = item.defaultMag
		b.Magazines = cleanStringSlice(b.Magazines)
		b.Weapons = cleanStringSlice(b.Weapons)
		b.Aliases = filterOutAlias(b.Aliases, b.DisplayName)
		b.InitSpeed = resolveDefaultBallisticSpeed(b.InitSpeed, item.defaultMag, item.catalogSpeed, item.ammoSpeed, item.firstMagSpeed, b.MagazineSpeeds)
		b.MagazineSpeeds = normalizeSpeedMap(b.MagazineSpeeds)
		if len(b.WeaponSpeeds) == 0 {
			b.WeaponSpeeds = nil
		}
		if b.AirFriction == 0 {
			b.AirFriction = EstimateAirFriction(b.InitSpeed, b.Caliber, b.Simulation)
		}
		b.Subsonic = b.InitSpeed > 0 && b.InitSpeed <= 360
		ballistics = append(ballistics, b)
	}

	sort.Slice(ballistics, func(i, j int) bool {
		return strings.ToLower(ballistics[i].Ammo) < strings.ToLower(ballistics[j].Ammo)
	})

	cat := &Catalog{
		SchemaVersion: SchemaVersion,
		GeneratedAt:   time.Now().UTC().Format(time.RFC3339),
		Features: Features{
			Explosives: opts.IncludeExplosives,
			Ballistics: opts.IncludeBallistics,
		},
		SourceCount:    len(sources),
		MunitionCount:  len(entries),
		BallisticCount: len(ballistics),
		Sources:        sources,
		Munitions:      entries,
		Ballistics:     ballistics,
	}
	cat.BuildIndex()
	return cat
}

func cloneBallisticEntry(b BallisticEntry) BallisticEntry {
	cp := b
	cp.Magazines = slices.Clone(b.Magazines)
	cp.Weapons = slices.Clone(b.Weapons)
	cp.Aliases = slices.Clone(b.Aliases)
	if len(b.MagazineSpeeds) > 0 {
		cp.MagazineSpeeds = make(map[string]float64, len(b.MagazineSpeeds))
		for k, v := range b.MagazineSpeeds {
			cp.MagazineSpeeds[k] = v
		}
	}
	if len(b.WeaponSpeeds) > 0 {
		cp.WeaponSpeeds = make(map[string]float64, len(b.WeaponSpeeds))
		for k, v := range b.WeaponSpeeds {
			cp.WeaponSpeeds[k] = v
		}
	}
	return cp
}

// resolveDefaultBallisticSpeed selects a deterministic default speed for an
// ammo entry independent of dump line and file ordering:
//  1. Speed of CfgAmmo.default_magazine when present in MagazineSpeeds.
//  2. Authoritative InitSpeed already resolved in a pre-merged OCAP catalog.
//  3. Magazine speed closest to CfgAmmo.typicalSpeed (tie-breaking higher) when
//     typicalSpeed is known.
//  4. First magazine speed seen, or CfgAmmo.typicalSpeed when no magazines exist.
func resolveDefaultBallisticSpeed(
	current float64,
	defaultMagSpeedKey string,
	catalogSpeed, ammoSpeed, firstMagSpeed float64,
	magSpeeds map[string]float64,
) float64 {
	if defaultMagSpeedKey != "" {
		if s := magSpeeds[defaultMagSpeedKey]; s > 0 {
			return roundTenths(s)
		}
	}
	if catalogSpeed > 0 {
		return roundTenths(catalogSpeed)
	}
	if ammoSpeed > 0 && len(magSpeeds) > 0 {
		best := 0.0
		bestDiff := math.MaxFloat64
		for _, s := range magSpeeds {
			if s <= 0 {
				continue
			}
			diff := math.Abs(s - ammoSpeed)
			if diff < bestDiff-1e-6 || (math.Abs(diff-bestDiff) <= 1e-6 && s > best) {
				bestDiff = diff
				best = s
			}
		}
		if best > 0 {
			return roundTenths(best)
		}
	}
	if firstMagSpeed > 0 {
		return roundTenths(firstMagSpeed)
	}
	return roundTenths(current)
}

// normalizeSpeedMap normalizes keys and rounds positive speeds while keeping
// every listed magazine speed so later merges across slim catalogs never lose
// per-magazine velocities when an ammo's default InitSpeed differs.
func normalizeSpeedMap(speeds map[string]float64) map[string]float64 {
	if len(speeds) == 0 {
		return nil
	}
	out := make(map[string]float64, len(speeds))
	for k, v := range speeds {
		rounded := roundTenths(v)
		if rounded <= 0 {
			continue
		}
		if nk := normalizeNameKey(k); nk != "" {
			out[nk] = rounded
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func mergeBallisticEntry(dst *BallisticEntry, dstFromAmmo bool, src BallisticEntry, srcFromAmmo bool) {
	if src.DisplayName != "" {
		if dst.DisplayName == "" || (isRawClassDisplayName(dst.DisplayName, dst.Ammo) && !isRawClassDisplayName(src.DisplayName, src.Ammo)) {
			if dst.DisplayName != "" {
				dst.Aliases = append(dst.Aliases, dst.DisplayName)
			}
			dst.DisplayName = src.DisplayName
		} else if !strings.EqualFold(dst.DisplayName, src.DisplayName) {
			dst.Aliases = append(dst.Aliases, src.DisplayName)
		}
	}
	dst.Magazines = append(dst.Magazines, src.Magazines...)
	dst.Weapons = append(dst.Weapons, src.Weapons...)
	dst.Aliases = append(dst.Aliases, src.Aliases...)
	if len(src.MagazineSpeeds) > 0 {
		if dst.MagazineSpeeds == nil {
			dst.MagazineSpeeds = make(map[string]float64, len(src.MagazineSpeeds))
		}
		for k, v := range src.MagazineSpeeds {
			if v > 0 {
				if _, exists := dst.MagazineSpeeds[k]; !exists {
					dst.MagazineSpeeds[k] = roundTenths(v)
				}
			}
		}
	}
	if len(src.WeaponSpeeds) > 0 {
		if dst.WeaponSpeeds == nil {
			dst.WeaponSpeeds = make(map[string]float64, len(src.WeaponSpeeds))
		}
		for k, v := range src.WeaponSpeeds {
			if v != 0 {
				if _, exists := dst.WeaponSpeeds[k]; !exists {
					dst.WeaponSpeeds[k] = v
				}
			}
		}
	}

	preferSrc := srcFromAmmo && !dstFromAmmo
	dst.Simulation = pickString(dst.Simulation, src.Simulation, preferSrc)
	// Final default InitSpeed is chosen deterministically after merge via
	// resolveDefaultBallisticSpeed; only fill an unset speed here.
	if dst.InitSpeed <= 0 && src.InitSpeed > 0 {
		dst.InitSpeed = src.InitSpeed
	}
	if src.AirFriction != 0 && (dst.AirFriction == 0 || preferSrc) {
		dst.AirFriction = src.AirFriction
	}
	dst.Caliber = pickPositive(dst.Caliber, src.Caliber, preferSrc)
}

func cloneEntry(e Entry) Entry {
	cp := e
	cp.Aliases = slices.Clone(e.Aliases)
	cp.Magazines = slices.Clone(e.Magazines)
	cp.Icons = slices.Clone(e.Icons)
	cp.Tags = slices.Clone(e.Tags)
	cp.Addons = slices.Clone(e.Addons)
	if e.ACEFrag != nil {
		af := *e.ACEFrag
		cp.ACEFrag = &af
	}
	return cp
}

func mergeEntry(dst *Entry, dstFromAmmo bool, src Entry, srcFromAmmo bool) {
	// Prefer a human-readable display name over a raw classname, preserving all
	// alternate names as aliases so markers in any mod/language still resolve.
	if src.DisplayName != "" {
		if dst.DisplayName == "" || (isRawClassDisplayName(dst.DisplayName, dst.Ammo) && !isRawClassDisplayName(src.DisplayName, src.Ammo)) {
			if dst.DisplayName != "" {
				dst.Aliases = append(dst.Aliases, dst.DisplayName)
			}
			dst.DisplayName = src.DisplayName
		} else if !strings.EqualFold(dst.DisplayName, src.DisplayName) {
			dst.Aliases = append(dst.Aliases, src.DisplayName)
		}
	}
	dst.Aliases = append(dst.Aliases, src.Aliases...)
	dst.Magazines = append(dst.Magazines, src.Magazines...)
	dst.Icons = append(dst.Icons, src.Icons...)
	dst.Addons = append(dst.Addons, src.Addons...)
	dst.Tags = append(dst.Tags, src.Tags...)

	// Direct CfgAmmo records are authoritative for ballistic/blast fields.
	preferSrc := srcFromAmmo && !dstFromAmmo

	dst.Simulation = pickString(dst.Simulation, src.Simulation, preferSrc)
	dst.Submunition = pickString(dst.Submunition, src.Submunition, preferSrc)
	dst.MineTrigger = pickString(dst.MineTrigger, src.MineTrigger, preferSrc)
	dst.Mod = pickString(dst.Mod, src.Mod, preferSrc && src.Mod != "")
	dst.ModDir = pickString(dst.ModDir, src.ModDir, preferSrc && src.ModDir != "")

	dst.Hit = pickPositive(dst.Hit, src.Hit, preferSrc)
	dst.IndirectHit = pickPositive(dst.IndirectHit, src.IndirectHit, preferSrc)
	dst.IndirectHitRange = pickPositive(dst.IndirectHitRange, src.IndirectHitRange, preferSrc)
	dst.Explosive = pickPositive(dst.Explosive, src.Explosive, preferSrc)
	dst.Caliber = pickPositive(dst.Caliber, src.Caliber, preferSrc)
	dst.InitSpeed = pickPositive(dst.InitSpeed, src.InitSpeed, !srcFromAmmo && dstFromAmmo)
	if src.AirFriction != 0 && (dst.AirFriction == 0 || preferSrc) {
		dst.AirFriction = src.AirFriction
	}
	dst.DangerRadiusHit = pickPositive(dst.DangerRadiusHit, src.DangerRadiusHit, preferSrc)
	dst.SuppressionRadiusHit = pickPositive(dst.SuppressionRadiusHit, src.SuppressionRadiusHit, preferSrc)

	if src.ACEFrag != nil && !src.ACEFrag.IsEmpty() {
		if dst.ACEFrag == nil || dst.ACEFrag.IsEmpty() || preferSrc {
			af := *src.ACEFrag
			dst.ACEFrag = &af
		}
	}
}

func isRawClassDisplayName(displayName, ammo string) bool {
	return strings.EqualFold(strings.TrimSpace(displayName), strings.TrimSpace(ammo))
}

func pickString(dst, src string, preferSrc bool) string {
	if src == "" {
		return dst
	}
	if dst == "" || preferSrc {
		return src
	}
	return dst
}

func pickPositive(dst, src float64, preferSrc bool) float64 {
	if src <= 0 {
		return dst
	}
	if dst <= 0 || preferSrc {
		return src
	}
	return dst
}

// DiscoverInputFiles globs dir/* and returns sorted catalog/dump source files,
// ignoring subdirectories, hidden/temp files, READMEs, and the generated merged catalog.
func DiscoverInputFiles(dir string) ([]string, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, nil
	}
	if _, err := os.Stat(dir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}

	matches, err := filepath.Glob(filepath.Join(dir, "*"))
	if err != nil {
		return nil, err
	}

	var files []string
	for _, match := range matches {
		info, err := os.Stat(match)
		if err != nil || info.IsDir() {
			continue
		}
		base := filepath.Base(match)
		if shouldSkipCatalogFile(base) {
			continue
		}
		files = append(files, match)
	}
	sort.Strings(files)
	return files, nil
}

func shouldSkipCatalogFile(base string) bool {
	lower := strings.ToLower(base)
	if strings.HasPrefix(base, ".") || strings.HasSuffix(lower, ".tmp") || strings.HasSuffix(lower, ".bak") {
		return true
	}
	if lower == MergedCatalogFilename || strings.HasPrefix(lower, "readme") {
		return true
	}
	return false
}

// ErrCacheWrite indicates that merging succeeded in memory but writing the
// optional dir/catalog.merged.json cache failed (for example on a read-only mount).
var ErrCacheWrite = errors.New("write merged munitions catalog")

// LoadDir reads and merges all catalog/dump files matched by dir/* without
// writing catalog.merged.json.
func LoadDir(dir string) (*Catalog, error) {
	return LoadDirWithOptions(dir, DefaultOptions())
}

// LoadDirWithOptions reads and merges all catalog/dump files matched by dir/*
// according to opts without writing catalog.merged.json.
func LoadDirWithOptions(dir string, opts Options) (*Catalog, error) {
	cat, _, err := loadDirInternal(dir, opts)
	return cat, err
}

func loadDirInternal(dir string, opts Options) (*Catalog, bool, error) {
	if (!opts.IncludeExplosives && !opts.IncludeBallistics) || strings.TrimSpace(dir) == "" {
		return EmptyCatalogWithOptions(opts), false, nil
	}
	if _, err := os.Stat(dir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return EmptyCatalogWithOptions(opts), false, nil
		}
		return nil, false, err
	}

	inputs, err := DiscoverInputFiles(dir)
	if err != nil {
		return nil, false, err
	}

	mergedPath := filepath.Join(dir, MergedCatalogFilename)

	// No raw source files: fall back to a pre-merged catalog if present.
	if len(inputs) == 0 {
		if _, err := os.Stat(mergedPath); err == nil {
			res, err := ParseFile(mergedPath)
			if err != nil {
				return nil, false, fmt.Errorf("load %s: %w", mergedPath, err)
			}
			return MergeWithOptions([]*ParseResult{res}, opts), false, nil
		}
		return EmptyCatalogWithOptions(opts), false, nil
	}

	parsed := make([]*ParseResult, 0, len(inputs))
	for _, path := range inputs {
		res, err := ParseFile(path)
		if err != nil {
			slog.Warn("skipping unreadable munitions catalog file", "file", path, "error", err)
			continue
		}
		parsed = append(parsed, res)
	}

	return MergeWithOptions(parsed, opts), true, nil
}

// LoadAndSyncDir reads all catalog/dump files matched by dir/* using DefaultOptions.
func LoadAndSyncDir(dir string) (*Catalog, error) {
	return LoadAndSyncDirWithOptions(dir, DefaultOptions())
}

// LoadAndSyncDirWithOptions reads all catalog/dump files matched by dir/*,
// deduplicates and merges them according to opts, and writes dir/catalog.merged.json
// when source files are present.
//
// If writing the merged cache fails (e.g. a read-only mount), the merged catalog
// is still returned alongside an error wrapping ErrCacheWrite so callers can warn
// and keep using the in-memory catalog.
func LoadAndSyncDirWithOptions(dir string, opts Options) (*Catalog, error) {
	cat, hadSources, err := loadDirInternal(dir, opts)
	if err != nil || !hadSources {
		return cat, err
	}

	mergedPath := filepath.Join(dir, MergedCatalogFilename)
	if err := WriteCatalogIfChanged(mergedPath, cat); err != nil {
		return cat, fmt.Errorf("%w: %w", ErrCacheWrite, err)
	}
	return cat, nil
}

// WriteCatalog writes cat as formatted JSON atomically via temp file + rename.
func WriteCatalog(path string, cat *Catalog) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(cat, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')

	tmp, err := os.CreateTemp(filepath.Dir(path), ".munitions-catalog-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)

	if _, err := tmp.Write(encoded); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmpName, 0o644); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

// WriteCatalogIfChanged writes cat only when the target file does not exist or
// its content (ignoring generatedAt) differs from cat.
func WriteCatalogIfChanged(path string, cat *Catalog) error {
	if existingBytes, err := os.ReadFile(path); err == nil {
		var existing Catalog
		if json.Unmarshal(existingBytes, &existing) == nil && catalogsEquivalent(&existing, cat) {
			if existing.GeneratedAt != "" {
				cat.GeneratedAt = existing.GeneratedAt
			}
			return nil
		}
	}
	return WriteCatalog(path, cat)
}

func catalogsEquivalent(a, b *Catalog) bool {
	if a.SchemaVersion != b.SchemaVersion ||
		a.Features != b.Features ||
		a.SourceCount != b.SourceCount ||
		a.MunitionCount != b.MunitionCount ||
		a.BallisticCount != b.BallisticCount {
		return false
	}
	aa := *a
	bb := *b
	aa.GeneratedAt = ""
	bb.GeneratedAt = ""
	ab, err1 := json.Marshal(aa)
	bbBytes, err2 := json.Marshal(bb)
	return err1 == nil && err2 == nil && bytes.Equal(ab, bbBytes)
}

func normalizeModDir(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = strings.TrimRight(strings.ReplaceAll(s, "\\", "/"), "/")
	if idx := strings.LastIndex(s, "/"); idx >= 0 {
		s = s[idx+1:]
	}
	return s
}

func dedupeStringSlicePreserveOrder(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		key := strings.ToLower(trimmed)
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, trimmed)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func cleanStringSlice(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		key := strings.ToLower(trimmed)
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, trimmed)
	}
	if len(out) == 0 {
		return nil
	}
	sort.Slice(out, func(i, j int) bool {
		return strings.ToLower(out[i]) < strings.ToLower(out[j])
	})
	return out
}

func filterOutAlias(aliases []string, primary string) []string {
	if len(aliases) == 0 {
		return nil
	}
	primaryKey := normalizeNameKey(primary)
	out := make([]string, 0, len(aliases))
	seen := make(map[string]struct{}, len(aliases))
	for _, raw := range aliases {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		key := normalizeNameKey(trimmed)
		if key == primaryKey {
			continue
		}
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, trimmed)
	}
	if len(out) == 0 {
		return nil
	}
	sort.Slice(out, func(i, j int) bool {
		return strings.ToLower(out[i]) < strings.ToLower(out[j])
	})
	return out
}
