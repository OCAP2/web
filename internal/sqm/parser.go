// Package sqm parses Arma 3 Eden Editor mission.sqm files and extracts
// editor-placed static structures for 3D replay injection.
package sqm

import (
	"bytes"
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"

	"github.com/OCAP2/web/internal/buildings"
)

// ErrBinarizedSQM reports a rapified (binary raP) mission.sqm file.
var ErrBinarizedSQM = errors.New("mission.sqm is binarized (raP); export unbinarized or derapify it to plain text first")

const maxNestingDepth = 64

// Structure is one editor-placed structure in the same JSON payload shape
// emitted by the OCAP addon/extension as a "missionStructure" event.
type Structure struct {
	ID      uint32      `json:"id"`
	Class   string      `json:"class"`
	Model   string      `json:"model"`
	Pos     [3]float64  `json:"pos"`
	Dir     [3]float64  `json:"dir"`
	Up      [3]float64  `json:"up"`
	Scale   float64     `json:"scale,omitempty"`
	BBoxMin *[3]float64 `json:"bboxMin,omitempty"`
	BBoxMax *[3]float64 `json:"bboxMax,omitempty"`
}

// TerrainHideZone is one Eden Hide/Edit Terrain Objects zone in the same JSON
// payload shape emitted as a "terrainHideZone" general event.
// Filter matches Arma 3 ModuleHideTerrainObjects_F #filter bitmask:
// 1=buildings, 2=walls/fences, 4=vegetation, 8=misc/rocks.
type TerrainHideZone struct {
	Pos    [2]float64 `json:"pos"`
	A      float64    `json:"a"`
	B      float64    `json:"b"`
	Angle  float64    `json:"angle"`
	Rect   bool       `json:"rect"`
	Filter int        `json:"filter"`
	Hide   bool       `json:"hide"`
}

// ParseOptions controls structure extraction and catalog model matching.
type ParseOptions struct {
	// Catalog is an optional loaded 3D building catalog used to resolve
	// class names to P3D model paths and accurate bounding boxes.
	Catalog *buildings.Catalog
	// ClassModels optionally maps Arma class names (case-insensitive) to
	// P3D model paths, taking precedence over heuristic stem matching.
	ClassModels map[string]string
	// ExcludeClasses lists class names (case-insensitive) already tracked as
	// vehicles or non-structures in the recording.
	ExcludeClasses map[string]struct{}
	// StartID is the first structure ID to assign (defaults to 1 when 0).
	StartID uint32
	// IncludeAll disables non-structure clutter filtering and includes every
	// visible Empty-side object (still skipping excluded vehicle classes).
	IncludeAll bool
	// CatalogOnly skips objects whose class does not resolve to a model path.
	CatalogOnly bool
}

// ParseResult summarizes parsed mission.sqm objects and extracted structures.
type ParseResult struct {
	ParsedObjects    int
	SkippedObjects   int
	CatalogMatched   int
	UnmatchedClasses []string
	Structures       []Structure
	HideZones        []TerrainHideZone
}

// ParseStructures parses a plain-text Arma 3 mission.sqm document and extracts
// editor-placed static structures suitable for 3D replay.
func ParseStructures(data []byte, opts ParseOptions) (*ParseResult, error) {
	if len(data) >= 4 && bytes.Equal(data[:4], []byte{0, 'r', 'a', 'P'}) {
		return nil, ErrBinarizedSQM
	}
	// Strip UTF-8 BOM if present.
	data = bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})

	tokens, err := tokenize(string(data))
	if err != nil {
		return nil, err
	}
	p := &sqmParser{tokens: tokens}
	root, err := p.parseBlock(0)
	if err != nil {
		return nil, err
	}

	mission, ok := root["Mission"].(sqmClass)
	if !ok {
		return nil, errors.New("mission.sqm missing Mission class")
	}
	entities, ok := mission["Entities"].(sqmClass)
	if !ok {
		return &ParseResult{}, nil
	}

	stemIdx := buildCatalogStemIndex(opts.Catalog)
	classModels := normalizeClassMap(opts.ClassModels)
	excludeClasses := normalizeClassSet(opts.ExcludeClasses)

	nextID := opts.StartID
	if nextID == 0 {
		nextID = 1
	}

	var objects []sqmClass
	var logics []sqmClass
	collectEntities(entities, &objects, &logics)

	res := &ParseResult{ParsedObjects: len(objects)}
	unmatchedSet := make(map[string]struct{})

	for _, obj := range objects {
		side, _ := obj["side"].(string)
		if !strings.EqualFold(side, "Empty") {
			res.SkippedObjects++
			continue
		}
		attrs, _ := obj["Attributes"].(sqmClass)
		if isTruthy(attrs["hideObject"]) {
			res.SkippedObjects++
			continue
		}
		className, _ := obj["type"].(string)
		className = strings.TrimSpace(className)
		if className == "" {
			res.SkippedObjects++
			continue
		}
		lowerClass := strings.ToLower(className)
		if _, excluded := excludeClasses[lowerClass]; excluded {
			res.SkippedObjects++
			continue
		}

		posInfo, _ := obj["PositionInfo"].(sqmClass)
		rawPos, ok := floatSlice(posInfo["position"])
		if !ok || len(rawPos) < 3 {
			res.SkippedObjects++
			continue
		}
		angles, _ := floatSlice(posInfo["angles"])
		var ax, ay, az float64
		if len(angles) >= 3 {
			ax, ay, az = angles[0], angles[1], angles[2]
		}

		modelPath, catEntry, matched := resolveModel(lowerClass, classModels, opts.Catalog, stemIdx)
		isSimple := isTruthy(attrs["createAsSimpleObject"])

		if !opts.IncludeAll && !matched && !isLikelyStructure(lowerClass, isSimple) {
			res.SkippedObjects++
			continue
		}
		if opts.CatalogOnly && modelPath == "" {
			res.SkippedObjects++
			unmatchedSet[className] = struct{}{}
			continue
		}
		if !matched && modelPath == "" {
			unmatchedSet[className] = struct{}{}
		}
		if matched {
			res.CatalogMatched++
		}

		// Arma 3 Eden SQM stores position[] as [X_east, Z_ASL, Y_north].
		pos := [3]float64{
			roundTo(rawPos[0], 2),
			roundTo(rawPos[2], 2),
			roundTo(rawPos[1], 2),
		}
		dir, up := edenAnglesToDirUp(ax, ay, az)
		scale := extractScale(obj, attrs)

		s := Structure{
			ID:    nextID,
			Class: className,
			Model: modelPath,
			Pos:   pos,
			Dir:   dir,
			Up:    up,
		}
		if math.Abs(scale-1.0) > 1e-3 {
			s.Scale = scale
		}
		if catEntry != nil {
			bmin, bmax := bboxFromCatalog(*catEntry)
			s.BBoxMin = &bmin
			s.BBoxMax = &bmax
		} else {
			bmin := [3]float64{-2.0, -2.0, 0}
			bmax := [3]float64{2.0, 2.0, 3.0}
			s.BBoxMin = &bmin
			s.BBoxMax = &bmax
		}

		res.Structures = append(res.Structures, s)
		nextID++
	}

	for _, logic := range logics {
		if zone, ok := parseHideTerrainLogic(logic); ok {
			res.HideZones = append(res.HideZones, zone)
		}
	}

	if len(unmatchedSet) > 0 {
		res.UnmatchedClasses = make([]string, 0, len(unmatchedSet))
		for c := range unmatchedSet {
			res.UnmatchedClasses = append(res.UnmatchedClasses, c)
		}
		sort.Strings(res.UnmatchedClasses)
	}
	return res, nil
}

// edenAnglesToDirUp converts Arma 3 Eden Editor PositionInfo.angles
// ([rotX, rotY, rotZ] in radians) into Arma scripting unit vectorDir and
// vectorUp ([X_east, Y_north, Z_up]).
//
// Eden applies R = Rz(rotZ) * Rx(rotX) * Ry(rotY) in Eden's (X, Y_up, Z_north)
// basis, where forward = (0, 0, 1) and up = (0, 1, 0).
func edenAnglesToDirUp(ax, ay, az float64) ([3]float64, [3]float64) {
	sx, cx := math.Sin(ax), math.Cos(ax)
	sy, cy := math.Sin(ay), math.Cos(ay)
	sz, cz := math.Sin(az), math.Cos(az)

	// Rz(az) * Rx(ax) * Ry(ay)
	// Column 2 (forward in Eden) and Column 1 (up in Eden):
	// First Rx(ax) * Ry(ay):
	//   col1 = [0, cx, sx]
	//   col2 = [sy, -sx*cy, cx*cy]
	// Then left-multiply by Rz(az) = [[cz,-sz,0],[sz,cz,0],[0,0,1]]:
	fx := cz*sy - sz*(-sx*cy)
	fy := sz*sy + cz*(-sx*cy) // Eden Y_up -> Arma Z
	fz := cx * cy             // Eden Z_north -> Arma Y

	ux := -sz * cx
	uy := cz * cx // Eden Y_up -> Arma Z
	uz := sx      // Eden Z_north -> Arma Y

	return normalizeVec3([3]float64{fx, fz, fy}, [3]float64{0, 1, 0}),
		normalizeVec3([3]float64{ux, uz, uy}, [3]float64{0, 0, 1})
}

func normalizeVec3(v, fallback [3]float64) [3]float64 {
	n := math.Sqrt(v[0]*v[0] + v[1]*v[1] + v[2]*v[2])
	if math.IsNaN(n) || math.IsInf(n, 0) || n <= 1e-6 {
		return fallback
	}
	return [3]float64{roundTo(v[0]/n, 4), roundTo(v[1]/n, 4), roundTo(v[2]/n, 4)}
}

func roundTo(v float64, decimals int) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	pow := math.Pow(10, float64(decimals))
	r := math.Round(v*pow) / pow
	if r == 0 {
		return 0 // avoid -0
	}
	return r
}

func extractScale(obj, attrs sqmClass) float64 {
	for _, raw := range []any{obj["scale"], attrs["scale"]} {
		if f, ok := asFloat(raw); ok && !math.IsNaN(f) && !math.IsInf(f, 0) && f >= 0.05 && f <= 50.0 {
			return roundTo(f, 3)
		}
	}
	return 1.0
}

func bboxFromCatalog(m buildings.PublicModel) ([3]float64, [3]float64) {
	hx := roundTo(m.SizeM[0]/2, 2)
	hy := roundTo(m.SizeM[1]/2, 2)
	hz := roundTo(m.SizeM[2]/2, 2)
	if m.Pivot == "ground" {
		return [3]float64{-hx, -hy, 0}, [3]float64{hx, hy, roundTo(m.SizeM[2], 2)}
	}
	return [3]float64{-hx, -hy, -hz}, [3]float64{hx, hy, hz}
}

func buildCatalogStemIndex(cat *buildings.Catalog) map[string]buildings.PublicModel {
	if cat == nil || len(cat.Models) == 0 {
		return nil
	}
	keys := make([]string, 0, len(cat.Models))
	for k := range cat.Models {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	idx := make(map[string]buildings.PublicModel, len(keys))
	for _, k := range keys {
		stem := k
		if slash := strings.LastIndexByte(stem, '/'); slash >= 0 {
			stem = stem[slash+1:]
		}
		stem = strings.TrimSuffix(stem, ".p3d")
		if stem == "" {
			continue
		}
		if _, exists := idx[stem]; !exists {
			idx[stem] = cat.Models[k]
		}
	}
	return idx
}

func normalizeModelPath(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.ReplaceAll(s, `\`, "/")
	for strings.Contains(s, "//") {
		s = strings.ReplaceAll(s, "//", "/")
	}
	s = strings.TrimLeft(s, "/")
	return strings.ToLower(s)
}

func normalizeClassMap(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		lk := strings.ToLower(strings.TrimSpace(k))
		nv := normalizeModelPath(v)
		if lk != "" && nv != "" {
			out[lk] = nv
		}
	}
	return out
}

func normalizeClassSet(in map[string]struct{}) map[string]struct{} {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]struct{}, len(in))
	for k := range in {
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk != "" {
			out[lk] = struct{}{}
		}
	}
	return out
}

func resolveModel(lowerClass string, classModels map[string]string, cat *buildings.Catalog, stemIdx map[string]buildings.PublicModel) (string, *buildings.PublicModel, bool) {
	if explicit, ok := classModels[lowerClass]; ok {
		if cat != nil {
			if m, found := cat.Models[explicit]; found {
				return explicit, &m, true
			}
		}
		return explicit, nil, false
	}
	if cat != nil {
		if m, found := cat.Models[lowerClass]; found {
			return m.Key, &m, true
		}
	}
	if stemIdx != nil {
		if m, found := stemIdx[lowerClass]; found {
			return m.Key, &m, true
		}
		if trimmed, ok := strings.CutPrefix(lowerClass, "land_"); ok {
			if m, found := stemIdx[trimmed]; found {
				return m.Key, &m, true
			}
		}
	}
	return "", nil, false
}

var excludedPrefixes = []string{
	"box_",
	"weapon_",
	"item_",
	"groundweaponholder",
	"weaponholder",
	"reammobox",
	"b_supplycrate",
	"o_supplycrate",
	"i_supplycrate",
	"c_idap_supplycrate",
	"b_cargonet",
	"o_cargonet",
	"i_cargonet",
	"c_idap_cargonet",
	"ace_ied",
	"ace_box_",
	"ace_medicalsupplycrate",
	"land_helipadempty_f",
	"land_chair",
	"land_campingchair",
	"land_campingtable",
	"land_woodentable",
	"land_paperbox",
	"land_plasticcase",
	"land_foodsack",
	"land_laptop",
	"land_metalcase",
	"land_suitcase",
	"land_bucket",
	"land_canister",
	"land_bottle",
}

var structurePrefixes = []string{
	"land_",
	"camonet_",
	"flag_",
	"flagcarrier",
	"banner_",
	"sign",
	"fence",
	"hedgehog",
	"fort_",
	"bunker_",
	"trench_",
	"grad_envelope",
	"jbad_",
	"cup_a1_",
	"cup_a2_",
	"cup_house",
	"cup_wall",
	"rhs_flag_",
}

func isLikelyStructure(lowerClass string, isSimple bool) bool {
	for _, p := range excludedPrefixes {
		if strings.HasPrefix(lowerClass, p) {
			return false
		}
	}
	if isSimple {
		return true
	}
	for _, p := range structurePrefixes {
		if strings.HasPrefix(lowerClass, p) {
			return true
		}
	}
	return false
}

// --- Recursive-descent SQM parser ---

type sqmClass map[string]any

type tokKind int

const (
	tokIdent tokKind = iota
	tokString
	tokSymbol
)

type token struct {
	kind tokKind
	val  string
}

func tokenize(src string) ([]token, error) {
	var tokens []token
	i := 0
	n := len(src)
	for i < n {
		c := src[i]
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' {
			i++
			continue
		}
		if c == '/' && i+1 < n && src[i+1] == '/' {
			i += 2
			for i < n && src[i] != '\n' {
				i++
			}
			continue
		}
		if c == '/' && i+1 < n && src[i+1] == '*' {
			end := strings.Index(src[i+2:], "*/")
			if end < 0 {
				return nil, errors.New("unterminated block comment in mission.sqm")
			}
			i += 2 + end + 2
			continue
		}
		if c == '"' {
			i++
			var sb strings.Builder
			closed := false
			for i < n {
				if src[i] == '"' {
					if i+1 < n && src[i+1] == '"' {
						sb.WriteByte('"')
						i += 2
						continue
					}
					i++
					closed = true
					break
				}
				sb.WriteByte(src[i])
				i++
			}
			if !closed {
				return nil, errors.New("unterminated string literal in mission.sqm")
			}
			tokens = append(tokens, token{kind: tokString, val: sb.String()})
			continue
		}
		if strings.IndexByte("{}=;[],:", c) >= 0 {
			tokens = append(tokens, token{kind: tokSymbol, val: string(c)})
			i++
			continue
		}
		start := i
		for i < n && strings.IndexByte(" \t\r\n{}=;[],:\"", src[i]) < 0 {
			i++
		}
		tokens = append(tokens, token{kind: tokIdent, val: src[start:i]})
	}
	return tokens, nil
}

type sqmParser struct {
	tokens []token
	pos    int
}

func (p *sqmParser) peek() (token, bool) {
	if p.pos >= len(p.tokens) {
		return token{}, false
	}
	return p.tokens[p.pos], true
}

func (p *sqmParser) next() (token, bool) {
	if p.pos >= len(p.tokens) {
		return token{}, false
	}
	t := p.tokens[p.pos]
	p.pos++
	return t, true
}

func (p *sqmParser) parseBlock(depth int) (sqmClass, error) {
	if depth > maxNestingDepth {
		return nil, errors.New("mission.sqm nesting depth exceeded")
	}
	out := make(sqmClass)
	for {
		tok, ok := p.peek()
		if !ok {
			if depth > 0 {
				return nil, errors.New("unexpected end of mission.sqm inside class block")
			}
			return out, nil
		}
		if tok.kind == tokSymbol && tok.val == "}" {
			if depth == 0 {
				return nil, errors.New("unexpected '}' at top level of mission.sqm")
			}
			return out, nil
		}
		if tok.kind == tokSymbol && tok.val == ";" {
			p.pos++
			continue
		}
		if tok.kind != tokIdent {
			return nil, fmt.Errorf("unexpected token %q in mission.sqm", tok.val)
		}

		if tok.val == "class" {
			p.pos++
			nameTok, ok := p.next()
			if !ok || nameTok.kind != tokIdent {
				return nil, errors.New("expected class name in mission.sqm")
			}
			// Optional base class: `class Child : Parent { ... }`
			if nextTok, ok := p.peek(); ok && nextTok.kind == tokSymbol && nextTok.val == ":" {
				p.pos++
				if _, ok := p.next(); !ok {
					return nil, errors.New("expected base class name in mission.sqm")
				}
			}
			delim, ok := p.next()
			if !ok {
				return nil, errors.New("unexpected end of mission.sqm after class header")
			}
			if delim.kind == tokSymbol && delim.val == ";" {
				continue // forward declaration
			}
			if delim.kind != tokSymbol || delim.val != "{" {
				return nil, fmt.Errorf("expected '{' for class %s, got %q", nameTok.val, delim.val)
			}
			body, err := p.parseBlock(depth + 1)
			if err != nil {
				return nil, err
			}
			p.pos++ // consume '}'
			if semi, ok := p.peek(); ok && semi.kind == tokSymbol && semi.val == ";" {
				p.pos++
			}
			out[nameTok.val] = body
			continue
		}

		// Property assignment: `key = val;` or `key[] = { ... };`
		key := tok.val
		p.pos++
		if br, ok := p.peek(); ok && br.kind == tokSymbol && br.val == "[" {
			p.pos++
			closeBr, ok := p.next()
			if !ok || closeBr.kind != tokSymbol || closeBr.val != "]" {
				return nil, fmt.Errorf("expected ']' after '[' for %s", key)
			}
		}
		eq, ok := p.next()
		if !ok || eq.kind != tokSymbol || eq.val != "=" {
			return nil, fmt.Errorf("expected '=' after %s", key)
		}
		val, err := p.parseValue(depth + 1)
		if err != nil {
			return nil, err
		}
		if semi, ok := p.peek(); ok && semi.kind == tokSymbol && semi.val == ";" {
			p.pos++
		}
		out[key] = val
	}
}

func (p *sqmParser) parseValue(depth int) (any, error) {
	if depth > maxNestingDepth {
		return nil, errors.New("mission.sqm nesting depth exceeded")
	}
	tok, ok := p.next()
	if !ok {
		return nil, errors.New("unexpected end of mission.sqm expecting value")
	}
	if tok.kind == tokString {
		// Arma 3 SQM splits multi-line strings with `"part1" \n "part2"`.
		val := tok.val
		for {
			sep, ok := p.peek()
			if !ok || sep.kind != tokIdent || sep.val != `\n` {
				break
			}
			if p.pos+1 >= len(p.tokens) || p.tokens[p.pos+1].kind != tokString {
				break
			}
			p.pos += 2
			val += "\n" + p.tokens[p.pos-1].val
		}
		return val, nil
	}
	if tok.kind == tokSymbol && tok.val == "{" {
		var arr []any
		for {
			nextTok, ok := p.peek()
			if !ok {
				return nil, errors.New("unterminated array in mission.sqm")
			}
			if nextTok.kind == tokSymbol && nextTok.val == "}" {
				p.pos++
				return arr, nil
			}
			elem, err := p.parseValue(depth + 1)
			if err != nil {
				return nil, err
			}
			arr = append(arr, elem)
			if comma, ok := p.peek(); ok && comma.kind == tokSymbol && comma.val == "," {
				p.pos++
			}
		}
	}
	if tok.kind == tokIdent {
		if f, err := strconv.ParseFloat(tok.val, 64); err == nil {
			return f, nil
		}
		return tok.val, nil
	}
	return nil, fmt.Errorf("unexpected value token %q in mission.sqm", tok.val)
}

// collectEntities traverses class Entities / Layer / ItemN trees in deterministic key order.
func collectEntities(node sqmClass, objects *[]sqmClass, logics *[]sqmClass) {
	switch dt, _ := node["dataType"].(string); dt {
	case "Object":
		*objects = append(*objects, node)
	case "Logic":
		*logics = append(*logics, node)
	}
	keys := make([]string, 0, len(node))
	for k := range node {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		return itemKeyLess(keys[i], keys[j])
	})
	for _, k := range keys {
		if child, ok := node[k].(sqmClass); ok {
			collectEntities(child, objects, logics)
		}
	}
}

func customAttributeNumber(node sqmClass, prop string) (float64, bool) {
	ca, ok := node["CustomAttributes"].(sqmClass)
	if !ok {
		return 0, false
	}
	for _, v := range ca {
		attr, ok := v.(sqmClass)
		if !ok {
			continue
		}
		if name, _ := attr["property"].(string); name != prop {
			continue
		}
		val, _ := attr["Value"].(sqmClass)
		data, _ := val["data"].(sqmClass)
		return asFloat(data["value"])
	}
	return 0, false
}

func parseHideTerrainLogic(logic sqmClass) (TerrainHideZone, bool) {
	typeName, _ := logic["type"].(string)
	typeName = strings.TrimSpace(typeName)

	posInfo, _ := logic["PositionInfo"].(sqmClass)
	rawPos, ok := floatSlice(posInfo["position"])
	if !ok || len(rawPos) < 3 {
		return TerrainHideZone{}, false
	}

	if strings.EqualFold(typeName, "ModuleHideTerrainObjects_F") {
		filter := 15
		if f, ok := customAttributeNumber(logic, "#filter"); ok {
			filter = int(math.Round(f))
		}
		if filter <= 0 {
			return TerrainHideZone{}, false
		}
		a, b := 5.0, 5.0
		if sz, ok := floatSlice(logic["areaSize"]); ok && len(sz) >= 3 {
			a, b = sz[0], sz[2]
		}
		if a <= 0 || b <= 0 {
			return TerrainHideZone{}, false
		}
		angle := 0.0
		if ang, ok := floatSlice(posInfo["angles"]); ok && len(ang) >= 2 {
			deg := math.Mod(ang[1]*180.0/math.Pi, 360.0)
			if deg < 0 {
				deg += 360.0
			}
			angle = roundTo(deg, 2)
		}
		rect := isTruthy(logic["areaIsRectangle"]) || isTruthy(logic["isRectangle"])
		return TerrainHideZone{
			Pos:    [2]float64{roundTo(rawPos[0], 2), roundTo(rawPos[2], 2)},
			A:      roundTo(a, 2),
			B:      roundTo(b, 2),
			Angle:  angle,
			Rect:   rect,
			Filter: filter,
			Hide:   true,
		}, true
	}

	if strings.EqualFold(typeName, "ModuleEditTerrainObject_F") {
		state, ok := customAttributeNumber(logic, "#state")
		if !ok || int(math.Round(state)) != 5 {
			return TerrainHideZone{}, false
		}
		// defaultValue = "7" (buildings + walls + vegetation) in modules_f config.cpp.
		filter := 7
		if f, ok := customAttributeNumber(logic, "#filter"); ok {
			filter = int(math.Round(f))
		}
		if filter <= 0 {
			return TerrainHideZone{}, false
		}
		return TerrainHideZone{
			Pos:    [2]float64{roundTo(rawPos[0], 2), roundTo(rawPos[2], 2)},
			A:      4,
			B:      4,
			Angle:  0,
			Rect:   false,
			Filter: filter,
			Hide:   true,
		}, true
	}

	return TerrainHideZone{}, false
}

func itemKeyLess(a, b string) bool {
	if strings.HasPrefix(a, "Item") && strings.HasPrefix(b, "Item") {
		na, errA := strconv.Atoi(a[4:])
		nb, errB := strconv.Atoi(b[4:])
		if errA == nil && errB == nil {
			return na < nb
		}
	}
	return a < b
}

func asFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case int:
		return float64(x), true
	default:
		return 0, false
	}
}

func floatSlice(v any) ([]float64, bool) {
	arr, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]float64, 0, len(arr))
	for _, elem := range arr {
		f, ok := asFloat(elem)
		if !ok {
			return nil, false
		}
		out = append(out, f)
	}
	return out, true
}

func isTruthy(v any) bool {
	if f, ok := asFloat(v); ok {
		return f != 0
	}
	if s, ok := v.(string); ok {
		return strings.EqualFold(s, "true") || s == "1"
	}
	return false
}
