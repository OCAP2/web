package main

import (
	"os"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestMainPassesArgumentsAndReportsFailure(t *testing.T) {
	args, exit := os.Args, osExit
	t.Cleanup(func() { os.Args, osExit = args, exit })
	var codes []int
	osExit = func(code int) { codes = append(codes, code) }

	os.Args = []string{"ocap-testkit", "list"}
	main()
	require.Empty(t, codes)

	os.Args = []string{"ocap-testkit", "unexpected"}
	main()
	require.Equal(t, []int{1}, codes)
}
