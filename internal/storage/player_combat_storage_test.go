package storage

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestJSONManifestPreservesFramesFiredPresence(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rec.json")
	require.NoError(t, os.WriteFile(path, []byte(`{"entities":[{"id":1,"type":"unit","isPlayer":1,"framesFired":[]},{"id":2,"type":"unit","isPlayer":1},{"id":3,"type":"unit","isPlayer":1,"framesFired":[[4,[1,2,3]]]}]}`), 0o644))
	engine := NewJSONEngine(filepath.Dir(path))

	for _, load := range []struct {
		name string
		fn   func(context.Context, string) (*Manifest, error)
	}{
		{name: "full", fn: engine.GetManifest},
		{name: "streamed", fn: engine.StreamManifest},
	} {
		t.Run(load.name, func(t *testing.T) {
			manifest, err := load.fn(context.Background(), "rec")
			require.NoError(t, err)
			require.Len(t, manifest.Entities, 3)
			assert.True(t, manifest.Entities[0].HasFramesFired, "present empty array is explicit zero")
			assert.Empty(t, manifest.Entities[0].FramesFired)
			assert.False(t, manifest.Entities[1].HasFramesFired, "missing field remains unknown")
			assert.True(t, manifest.Entities[2].HasFramesFired)
			assert.Len(t, manifest.Entities[2].FramesFired, 1)
		})
	}
}

func TestProtobufFiredFramesSkipNilEntries(t *testing.T) {
	assert.Equal(t, []FiredFrame{{FrameNum: 4, PosX: 1, PosY: 2, PosZ: 3}},
		firedFramesV1([]*pbv1.FiredFrame{nil, {FrameNum: 4, PosX: 1, PosY: 2, PosZ: 3}}))
	assert.Equal(t, []FiredFrame{{FrameNum: 4}},
		firedFramesV2([]*pbv2.FiredFrame{nil, {FrameNum: 4}}))
}
