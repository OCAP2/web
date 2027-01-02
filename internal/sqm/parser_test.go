package sqm

import (
	"math"
	"strings"
	"testing"

	"github.com/OCAP2/web/internal/buildings"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func sampleCatalog() *buildings.Catalog {
	cat := buildings.EmptyCatalog()
	cat.Models["a3/structures_f/mil/bagbunker/bagbunker_tower_f.p3d"] = buildings.PublicModel{
		Key:     "a3/structures_f/mil/bagbunker/bagbunker_tower_f.p3d",
		GlbHash: strings.Repeat("a", 64),
		SizeM:   [3]float64{6.4, 9.8, 5.6},
		Pivot:   "model-origin",
	}
	cat.Models["a3/structures_f/mil/fortification/hbarrier_big_f.p3d"] = buildings.PublicModel{
		Key:     "a3/structures_f/mil/fortification/hbarrier_big_f.p3d",
		GlbHash: strings.Repeat("b", 64),
		SizeM:   [3]float64{8.0, 2.0, 2.4},
		Pivot:   "ground",
	}
	cat.Models["ca/misc2/bighbarrier.p3d"] = buildings.PublicModel{
		Key:     "ca/misc2/bighbarrier.p3d",
		GlbHash: strings.Repeat("c", 64),
		SizeM:   [3]float64{6.0, 1.5, 2.0},
		Pivot:   "model-origin",
	}
	cat.ModelCount = len(cat.Models)
	return cat
}

func TestParseStructures_FullWorkflow(t *testing.T) {
	sqmText := "\xEF\xBB\xBF" + `
// Line comment
/* Block comment */
version=54;
class ForwardDecl;
class Mission : BaseMission
{
	class Entities
	{
		items=2;
		class Item0
		{
			dataType="Layer";
			name="FOB";
			class Entities
			{
				items=10;
				class Item0
				{
					dataType="Object";
					class PositionInfo
					{
						position[]={16959.426, 159.7708, 6027.2031};
						angles[]={0, 0.55175477, 0};
					};
					side="Empty";
					type="Land_BagBunker_Tower_F";
					class Attributes
					{
						disableSimulation=1;
						init="hint ""hello""" \n "hint ""world""";
					};
				};
				class Item1
				{
					dataType="Object";
					class PositionInfo
					{
						position[]={10100.0, 170.0, 11500.0};
						angles[]={6.2341, 6.2207, 6.2812};
					};
					side="Empty";
					type="Land_HBarrier_large";
					scale=1.5;
				};
				class Item2
				{
					dataType="Object";
					class PositionInfo
					{
						position[]={10110.0, 170.0, 11500.0};
					};
					side="Empty";
					type="Land_HBarrier_Big_F";
				};
				class Item3
				{
					dataType="Object";
					class PositionInfo
					{
						position[]={10120.0, 170.0, 11500.0};
					};
					side="Empty";
					type="Land_UnknownWall_F";
				};
				class Item4
				{
					dataType="Object";
					class PositionInfo
					{
						position[]={10130.0, 170.0, 11500.0};
					};
					side="Empty";
					type="Custom_SimpleProp";
					class Attributes
					{
						createAsSimpleObject=1;
					};
				};
				class Item5
				{
					dataType="Object";
					class PositionInfo
					{
						position[]={10140.0, 170.0, 11500.0};
					};
					side="Empty";
					type="Land_BagBunker_Tower_F";
					class Attributes
					{
						hideObject="true";
					};
				};
				class Item6
				{
					dataType="Object";
					class PositionInfo
					{
						position[]={10150.0, 170.0, 11500.0};
					};
					side="Empty";
					type="Box_NATO_Ammo_F";
				};
				class Item7
				{
					dataType="Object";
					class PositionInfo
					{
						position[]={10160.0, 170.0, 11500.0};
					};
					side="Empty";
					type="B_MRAP_01_F";
				};
				class Item8
				{
					dataType="Object";
					class PositionInfo
					{
						position[]={10170.0, 170.0, 11500.0};
					};
					side="West";
					type="B_Soldier_F";
				};
				class Item9
				{
					dataType="Object";
					class PositionInfo
					{
						position[]={10180.0, 170.0, 11500.0};
					};
					side="Empty";
					type="";
				};
				class Item10
				{
					dataType="Object";
					side="Empty";
					type="Land_NoPos_F";
				};
			};
		};
		class Item1
		{
			dataType="Object";
			class PositionInfo
			{
				position[]={10200.0, 170.0, 11500.0};
			};
			side="Empty";
			type="a3/structures_f/mil/bagbunker/bagbunker_tower_f.p3d";
		};
	};
};
;
`
	res, err := ParseStructures([]byte(sqmText), ParseOptions{
		Catalog: sampleCatalog(),
		ClassModels: map[string]string{
			"Land_HBarrier_large": `\ca\\misc2\\bighbarrier.p3d`,
		},
		ExcludeClasses: map[string]struct{}{
			"B_MRAP_01_F": {},
		},
		StartID: 10,
	})
	require.NoError(t, err)
	assert.Equal(t, 12, res.ParsedObjects)
	assert.Equal(t, 6, res.SkippedObjects)
	assert.Equal(t, 4, res.CatalogMatched)
	assert.Equal(t, []string{"Custom_SimpleProp", "Land_UnknownWall_F"}, res.UnmatchedClasses)
	require.Len(t, res.Structures, 6)

	// Item0: BagBunker Tower -> stem matched, exact ASL swap and yaw.
	s0 := res.Structures[0]
	assert.Equal(t, uint32(10), s0.ID)
	assert.Equal(t, "Land_BagBunker_Tower_F", s0.Class)
	assert.Equal(t, "a3/structures_f/mil/bagbunker/bagbunker_tower_f.p3d", s0.Model)
	assert.Equal(t, [3]float64{16959.43, 6027.2, 159.77}, s0.Pos)
	assert.InDelta(t, 0.5242, s0.Dir[0], 0.001)
	assert.InDelta(t, 0.8516, s0.Dir[1], 0.001)
	assert.Equal(t, [3]float64{0, 0, 1}, s0.Up)
	require.NotNil(t, s0.BBoxMin)
	assert.Equal(t, [3]float64{-3.2, -4.9, -2.8}, *s0.BBoxMin)

	// Item1: tilted HBarrier -> explicit ClassModels override + exact 3D angles + scale.
	s1 := res.Structures[1]
	assert.Equal(t, "ca/misc2/bighbarrier.p3d", s1.Model)
	assert.Equal(t, 1.5, s1.Scale)
	assert.InDelta(t, -0.0624, s1.Dir[0], 0.001)
	assert.InDelta(t, 0.9968, s1.Dir[1], 0.001)
	assert.InDelta(t, 0.0491, s1.Dir[2], 0.001)
	assert.InDelta(t, 0.002, s1.Up[0], 0.001)
	assert.InDelta(t, -0.0491, s1.Up[1], 0.001)
	assert.InDelta(t, 0.9988, s1.Up[2], 0.001)

	// Item2: ground pivot bbox.
	s2 := res.Structures[2]
	require.NotNil(t, s2.BBoxMin)
	require.NotNil(t, s2.BBoxMax)
	assert.Equal(t, 0.0, s2.BBoxMin[2])
	assert.Equal(t, 2.4, s2.BBoxMax[2])

	// Item3: unmatched Land_ class keeps fallback proxy bbox.
	s3 := res.Structures[3]
	assert.Empty(t, s3.Model)
	require.NotNil(t, s3.BBoxMax)
	assert.Equal(t, [3]float64{2, 2, 3}, *s3.BBoxMax)

	// Item4: simple object included even without Land_ prefix.
	assert.Equal(t, "Custom_SimpleProp", res.Structures[4].Class)

	// Top-level Item1: direct catalog key match.
	assert.Equal(t, "a3/structures_f/mil/bagbunker/bagbunker_tower_f.p3d", res.Structures[5].Model)
}

func TestParseStructures_OptionsAndEdgeCases(t *testing.T) {
	// Missing Entities returns empty result without error.
	res, err := ParseStructures([]byte(`version=54; class Mission {};`), ParseOptions{})
	require.NoError(t, err)
	assert.Empty(t, res.Structures)

	// CatalogOnly skips unmatched structures; IncludeAll keeps non-Land props;
	// Explicit classModel not in catalog still provides model path.
	src := `
	version=54;
	class Mission {
		class Entities {
			class Item0 {
				dataType="Object";
				class PositionInfo { position[]={10, 5, 20}; };
				side="Empty";
				type="Box_NATO_Ammo_F";
			};
			class Item1 {
				dataType="Object";
				class PositionInfo { position[]={30, 5, 40}; };
				side="Empty";
				type="Custom_Explicit";
			};
			class Item2 {
				dataType="Object";
				class PositionInfo { position[]={50, 5, 60}; };
				side="Empty";
				type="Land_Unmatched_F";
			};
			class Item3 {
				dataType="Object";
				class PositionInfo { position[]={70, 5, 80}; };
				side="Empty";
				type="bagbunker_tower_f";
			};
		};
	};`
	resAll, err := ParseStructures([]byte(src), ParseOptions{
		IncludeAll:  true,
		Catalog:     sampleCatalog(),
		ClassModels: map[string]string{"Custom_Explicit": "custom/model.p3d"},
	})
	require.NoError(t, err)
	assert.Len(t, resAll.Structures, 4)
	assert.Equal(t, "custom/model.p3d", resAll.Structures[1].Model)
	assert.Equal(t, "a3/structures_f/mil/bagbunker/bagbunker_tower_f.p3d", resAll.Structures[3].Model)

	resCatOnly, err := ParseStructures([]byte(src), ParseOptions{
		CatalogOnly: true,
		Catalog:     sampleCatalog(),
	})
	require.NoError(t, err)
	assert.Len(t, resCatOnly.Structures, 1)
	assert.Equal(t, []string{"Land_Unmatched_F"}, resCatOnly.UnmatchedClasses)
}

func TestParseStructures_Errors(t *testing.T) {
	_, err := ParseStructures([]byte{0, 'r', 'a', 'P', 1, 2}, ParseOptions{})
	require.ErrorIs(t, err, ErrBinarizedSQM)

	cases := []struct {
		name string
		src  string
	}{
		{"unterminated comment", `/* oops`},
		{"unterminated string", `class Mission { name="oops };`},
		{"missing mission", `version=54;`},
		{"unexpected top-level close brace", `}`},
		{"unexpected string in block", `class Mission { "str"; };`},
		{"unexpected token", `123 = 4;`},
		{"missing class name", `class`},
		{"missing base class", `class A :`},
		{"eof after class header", `class A`},
		{"bad class delimiter", `class A = 1;`},
		{"unclosed class", `class Mission {`},
		{"bad array bracket", `class Mission { pos[ = 1; };`},
		{"missing equals", `class Mission { x 1; };`},
		{"eof value", `class Mission { x=`},
		{"unterminated array", `class Mission { pos[]={1,2`},
		{"bad array elem", `class Mission { pos[]={=}; };`},
		{"bad value token", `class Mission { x=}; };`},
		{"dangling newline concat", `class Mission { x="a" \n 123; };`},
		{"deep nesting block", strings.Repeat("class A {", 70) + strings.Repeat("};", 70)},
		{"deep nesting array", "class Mission { a[]=" + strings.Repeat("{", 70) + strings.Repeat("}", 70) + "; };"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseStructures([]byte(tc.src), ParseOptions{})
			require.Error(t, err)
		})
	}
}

func TestHelpers(t *testing.T) {
	assert.Equal(t, [3]float64{0, 1, 0}, normalizeVec3([3]float64{0, 0, 0}, [3]float64{0, 1, 0}))
	assert.Equal(t, 0.0, roundTo(math.NaN(), 2))
	assert.Equal(t, 0.0, roundTo(math.Inf(1), 2))
	assert.Equal(t, 0.0, roundTo(-0.0001, 2))
	assert.False(t, isTruthy(nil))
	assert.True(t, isTruthy(1))
	assert.True(t, isTruthy("1"))
	_, ok := floatSlice([]any{"not-a-number"})
	assert.False(t, ok)
	assert.True(t, itemKeyLess("Item2", "Item10"))
	assert.True(t, itemKeyLess("A", "B"))
	assert.False(t, isLikelyStructure("unknown_vehicle_f", false))
	cat := buildings.EmptyCatalog()
	assert.Nil(t, buildCatalogStemIndex(cat))
	cat.Models["/.p3d"] = buildings.PublicModel{Key: "/.p3d"}
	assert.Empty(t, buildCatalogStemIndex(cat))

	// Duplicate stems deterministically keep the lexicographically first key.
	catDup := buildings.EmptyCatalog()
	catDup.Models["z/same.p3d"] = buildings.PublicModel{Key: "z/same.p3d"}
	catDup.Models["a/same.p3d"] = buildings.PublicModel{Key: "a/same.p3d"}
	dupIdx := buildCatalogStemIndex(catDup)
	assert.Equal(t, "a/same.p3d", dupIdx["same"].Key)

	// Non-numeric identifier value in mission.sqm (e.g. boolean keyword).
	resIdent, err := ParseStructures([]byte(`version=54; class Mission { flag=true; };`), ParseOptions{})
	require.NoError(t, err)
	assert.Empty(t, resIdent.Structures)
}

func TestParseStructures_HideTerrainModules(t *testing.T) {
	src := `
	version=54;
	class Mission {
		class Entities {
			class Item0 {
				dataType="Logic";
				class PositionInfo {
					position[]={7683.3, 2.9, 18113.8};
					angles[]={0, 1.5707963, 0};
				};
				areaSize[]={10, -1, 20};
				areaIsRectangle=1;
				flags=1;
				type="ModuleHideTerrainObjects_F";
				class CustomAttributes {
					class Attribute0 {
						property="#hideLocally";
						class Value { class data { value=1; }; };
					};
					class Attribute1 {
						property="#filter";
						class Value { class data { value=5; }; };
					};
					nAttributes=2;
				};
			};
			class Item1 {
				dataType="Logic";
				class PositionInfo {
					position[]={1000.0, 10.0, 2000.0};
					angles[]={0, -1.5707963, 0};
				};
				type="ModuleHideTerrainObjects_F";
			};
			class Item2 {
				dataType="Logic";
				class PositionInfo { position[]={500.0, 10.0, 600.0}; };
				areaSize[]={5, 0, 5};
				type="ModuleHideTerrainObjects_F";
				class CustomAttributes {
					class Attribute0 {
						property="#filter";
						class Value { class data { value=0; }; };
					};
				};
			};
			class Item3 {
				dataType="Logic";
				class PositionInfo { position[]={500.0, 10.0, 600.0}; };
				areaSize[]={0, 0, 5};
				type="ModuleHideTerrainObjects_F";
			};
			class Item4 {
				dataType="Logic";
				type="ModuleHideTerrainObjects_F";
			};
			class Item5 {
				dataType="Logic";
				class PositionInfo { position[]={3000.5, 12.0, 4000.25}; };
				type="ModuleEditTerrainObject_F";
				class CustomAttributes {
					class Attribute0 {
						property="#state";
						class Value { class data { value=5; }; };
					};
					class Attribute1 {
						property="#filter";
						class Value { class data { value=1; }; };
					};
				};
			};
			class Item5b {
				dataType="Logic";
				class PositionInfo { position[]={3050.0, 12.0, 4050.0}; };
				type="ModuleEditTerrainObject_F";
				class CustomAttributes {
					class Attribute0 {
						property="#state";
						class Value { class data { value=5; }; };
					};
				};
			};
			class Item6 {
				dataType="Logic";
				class PositionInfo { position[]={3100.0, 12.0, 4100.0}; };
				type="ModuleEditTerrainObject_F";
				class CustomAttributes {
					class Attribute0 {
						property="#state";
						class Value { class data { value=4; }; };
					};
					class Attribute1 {
						property="#name";
						class Value { class data { value="house1"; }; };
					};
				};
			};
			class Item6b {
				dataType="Logic";
				class PositionInfo { position[]={3150.0, 12.0, 4150.0}; };
				type="ModuleEditTerrainObject_F";
				class CustomAttributes {
					class Attribute0 {
						property="#name";
						class Value { class data { value="no_state"; }; };
					};
					nAttributes=1;
				};
			};
			class Item7 {
				dataType="Logic";
				class PositionInfo { position[]={3200.0, 12.0, 4200.0}; };
				type="ModuleEditTerrainObject_F";
				class CustomAttributes {
					class Attribute0 {
						property="#state";
						class Value { class data { value=5; }; };
					};
					class Attribute1 {
						property="#filter";
						class Value { class data { value=0; }; };
					};
				};
			};
			class Item8 {
				dataType="Logic";
				class PositionInfo { position[]={3300.0, 12.0, 4300.0}; };
				type="ModuleCurator_F";
			};
		};
	};`

	res, err := ParseStructures([]byte(src), ParseOptions{})
	require.NoError(t, err)
	require.Len(t, res.HideZones, 4)

	// Item0: rotated rectangle with custom #filter=5 (buildings + vegetation).
	assert.Equal(t, TerrainHideZone{
		Pos: [2]float64{7683.3, 18113.8}, A: 10, B: 20, Angle: 90, Rect: true, Filter: 5, Hide: true,
	}, res.HideZones[0])

	// Item1: defaults (5x5 ellipse, #filter=15, negative yaw wrapped to 270 deg).
	assert.Equal(t, TerrainHideZone{
		Pos: [2]float64{1000, 2000}, A: 5, B: 5, Angle: 270, Rect: false, Filter: 15, Hide: true,
	}, res.HideZones[1])

	// Item5: ModuleEditTerrainObject_F with #state=5 (STATE_HIDDEN) -> 4m circle.
	assert.Equal(t, TerrainHideZone{
		Pos: [2]float64{3000.5, 4000.25}, A: 4, B: 4, Angle: 0, Rect: false, Filter: 1, Hide: true,
	}, res.HideZones[2])

	// Item5b: ModuleEditTerrainObject_F defaults to #filter=7 per modules_f config.cpp.
	assert.Equal(t, TerrainHideZone{
		Pos: [2]float64{3050, 4050}, A: 4, B: 4, Angle: 0, Rect: false, Filter: 7, Hide: true,
	}, res.HideZones[3])
}
