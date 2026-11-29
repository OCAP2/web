package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestSelectCases(t *testing.T) {
	all, err := selectCases(nil)
	require.NoError(t, err)
	require.Equal(t, cases, all)

	selected, err := selectCases([]string{"startup", "filename-migration"})
	require.NoError(t, err)
	require.Len(t, selected, 2)
	require.Equal(t, "startup", selected[0].name)
	require.Equal(t, "filename-migration", selected[1].name)

	for _, names := range [][]string{{"unknown"}, {"startup", "startup"}} {
		_, err := selectCases(names)
		require.ErrorContains(t, err, "unknown or repeated case")
	}
}

func TestTestEnvironment(t *testing.T) {
	t.Setenv("OCAP_SECRET", "synthetic-secret")
	t.Setenv("GOPROXY", "https://proxy.example.invalid")
	t.Setenv("GOFLAGS", "-mod=vendor")
	t.Setenv("GOCACHE", t.TempDir())

	env := testEnvironment()
	require.Contains(t, env, "GOPROXY=off")
	require.Contains(t, env, "GOWORK=off")
	require.Contains(t, env, "GOCACHE="+os.Getenv("GOCACHE"))
	require.NotContains(t, env, "OCAP_SECRET=synthetic-secret")
	require.NotContains(t, env, "GOFLAGS=-mod=vendor")
	require.NotContains(t, env, "GOPROXY=https://proxy.example.invalid")
}

func TestRequireGoPasses(t *testing.T) {
	output := []byte("compile notice\n" +
		"{\"Action\":\"pass\",\"Package\":\"example.invalid/fixture\"}\n" +
		"{\"Action\":\"pass\",\"Test\":\"TestPass\"}\n" +
		"{\"Action\":\"skip\",\"Test\":\"TestSkip\"}\n")
	require.NoError(t, requireGoPasses(output, []string{"TestPass"}))
	require.ErrorContains(t, requireGoPasses(output, []string{"TestPass", "TestSkip"}), "TestSkip")
	require.ErrorContains(t, requireGoPasses(output, []string{"TestMissing"}), "TestMissing")
}

func TestRunValidatesArgumentsAndRoot(t *testing.T) {
	t.Chdir(t.TempDir())
	require.NoError(t, run([]string{"list"}))
	require.ErrorContains(t, run(nil), "usage")
	require.ErrorContains(t, run([]string{"run", "unknown"}), "unknown or repeated case")
	require.ErrorContains(t, run([]string{"run"}), "run from the repository root")
}

func TestRunWritesReportForEverySelectedCase(t *testing.T) {
	t.Chdir(t.TempDir())
	write := func(path, content string) {
		t.Helper()
		require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o755))
		require.NoError(t, os.WriteFile(path, []byte(content), 0o600))
	}
	write("testkit/cases.go", "package main\n")
	write("testkit/main.go", "package main\n")
	write("go.mod", "module example.invalid/testkit-fixture\n\ngo 1.23\n")
	write("fixture/fixture_test.go", "package fixture\n\nimport \"testing\"\n\nfunc TestReady(t *testing.T) {}\n")

	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Env = testEnvironment()
		out, err := cmd.CombinedOutput()
		require.NoError(t, err, "%s", out)
	}
	git("init", "-q", "--template=")
	git("-c", "user.name=Testkit Fixture", "-c", "user.email=fixture@example.invalid",
		"-c", "core.hooksPath=.git/disabled-hooks", "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "fixture")

	originalCases := cases
	t.Cleanup(func() { cases = originalCases })
	cases = []testCase{
		{"missing", "Missing Go selector", []testStep{{"./fixture", []string{"TestMissing"}}}},
		{"ready", "Passing Go selector", []testStep{{"./fixture", []string{"TestReady"}}}},
		{"missing-ui", "Missing UI input", []testStep{{"ui", []string{"missing.test.ts"}}}},
	}

	require.ErrorContains(t, run([]string{"run", "missing", "ready", "missing-ui"}), "2 of 3 testkit cases failed")

	runs, err := os.ReadDir("testkit/runs")
	require.NoError(t, err)
	require.Len(t, runs, 1)
	runDir := filepath.Join("testkit/runs", runs[0].Name())
	data, err := os.ReadFile(filepath.Join(runDir, "report.json"))
	require.NoError(t, err)
	var report runReport
	require.NoError(t, json.Unmarshal(data, &report))
	require.NotEmpty(t, report.Revision)
	require.True(t, report.Dirty)
	require.Equal(t, fixtureVersion, report.FixtureVersion)
	require.Len(t, report.TestkitSources, 2)
	require.Contains(t, report.Toolchain["go version"], "go version")
	require.Len(t, report.Cases, 3)

	missing, ready, missingUI := report.Cases[0], report.Cases[1], report.Cases[2]
	require.Equal(t, "fail", missing.Status)
	require.Contains(t, missing.Steps[0].Error, "missing passing result for TestMissing")
	require.Equal(t, "pass", ready.Status)
	log, err := os.ReadFile(filepath.Join(runDir, ready.Steps[0].Log))
	require.NoError(t, err)
	require.Contains(t, string(log), "\"Test\":\"TestReady\"")
	require.Equal(t, "fail", missingUI.Status)
	require.Equal(t, "ui", missingUI.Steps[0].Directory)
	require.Contains(t, missingUI.Steps[0].Error, "missing.test.ts")
}
