package server

import (
	"context"
	"testing"
	"testing/synctest"

	"github.com/stretchr/testify/require"
)

func TestAgentShutdownWaitsForOutstandingAdmissions(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h := &Handler{agentJobs: newAgentJobs(context.Background(), nil)}
		release, err := h.agentJobs.admit("convert")
		require.NoError(t, err)
		h.StopAgentJobs()
		_, err = h.agentJobs.admit("precompress")
		require.Error(t, err)

		drained := make(chan struct{})
		go func() {
			h.WaitForAgentJobs()
			close(drained)
		}()
		synctest.Wait()
		select {
		case <-drained:
			t.Fatal("shutdown returned during job preparation")
		default:
		}
		release()
		<-drained
	})
}
