package testkit

import (
	"context"
	"encoding/json"
	"errors"
	"io"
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
	require.NoError(t, Run([]string{"list"}, io.Discard, io.Discard))
	require.ErrorContains(t, Run(nil, io.Discard, io.Discard), "usage")
	require.ErrorContains(t, Run([]string{"run", "unknown"}, io.Discard, io.Discard), "unknown or repeated case")
	require.ErrorContains(t, Run([]string{"run"}, io.Discard, io.Discard), "run from the repository root")
}

func setupRoot(t *testing.T) {
	t.Helper()
	t.Chdir(t.TempDir())
	writeFixture(t, "cmd/ocap-testkit/main.go", "package main\n")
	writeFixture(t, "internal/testkit/runner.go", "package testkit\n")
	writeFixture(t, "internal/testkit/cases.go", "package testkit\n")
}

func writeFixture(t *testing.T, path, content string) {
	t.Helper()
	require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o755))
	require.NoError(t, os.WriteFile(path, []byte(content), 0o600))
}

func useCases(t *testing.T, selected ...testCase) {
	t.Helper()
	old := cases
	t.Cleanup(func() { cases = old })
	cases = selected
}

func TestRunWritesReportForEverySelectedCase(t *testing.T) {
	setupRoot(t)
	writeFixture(t, "go.mod", "module example.invalid/testkit-fixture\n\ngo 1.23\n")
	writeFixture(t, "fixture/fixture_test.go", "package fixture\n\nimport \"testing\"\n\nfunc TestReady(t *testing.T) {}\n")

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

	useCases(t,
		testCase{"missing", "Missing Go selector", []testStep{{"./fixture", []string{"TestMissing"}}}},
		testCase{"ready", "Passing Go selector", []testStep{{"./fixture", []string{"TestReady"}}}},
		testCase{"missing-ui", "Missing UI input", []testStep{{"ui", []string{"missing.test.ts"}}}},
	)

	require.ErrorContains(t, Run([]string{"run", "missing", "ready", "missing-ui"}, io.Discard, io.Discard), "2 of 3 testkit cases failed")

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
	require.Len(t, report.TestkitSources, 3)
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

func TestRunReportsRepositoryErrors(t *testing.T) {
	setupRoot(t)
	for _, failing := range []string{"rev-parse", "status"} {
		t.Run(failing, func(t *testing.T) {
			execute := func(_ context.Context, _ string, _ []string, args []string) ([]byte, error) {
				if args[1] == failing {
					return nil, errors.New("git unavailable")
				}
				return []byte("fixture-revision\n"), nil
			}
			require.ErrorContains(t, run([]string{"run"}, io.Discard, io.Discard, execute), "git "+failing)
		})
	}
	require.NoDirExists(t, reportsDir)
}

func TestRunReportsOutputErrors(t *testing.T) {
	t.Run("report root blocked", func(t *testing.T) {
		setupRoot(t)
		writeFixture(t, reportsDir, "occupied")
		require.ErrorContains(t, run([]string{"run"}, io.Discard, io.Discard, successfulCommand), "runs")
	})

	t.Run("report file blocked", func(t *testing.T) {
		setupRoot(t)
		useCases(t, testCase{"fixture", "Report test", []testStep{{"./fixture", []string{"TestReady"}}}})
		execute := func(ctx context.Context, dir string, env, args []string) ([]byte, error) {
			if args[1] == "test" {
				runs, err := os.ReadDir(reportsDir)
				require.NoError(t, err)
				require.Len(t, runs, 1)
				require.NoError(t, os.Mkdir(filepath.Join(reportsDir, runs[0].Name(), "report.json"), 0o755))
			}
			return successfulCommand(ctx, dir, env, args)
		}
		require.ErrorContains(t, run([]string{"run"}, io.Discard, io.Discard, execute), "report.json")
	})
}

func TestRunRecordsMixedCaseWithRaceDetector(t *testing.T) {
	setupRoot(t)
	writeFixture(t, "ui/fixture.test.ts", "// synthetic test")
	useCases(t, testCase{"fixture", "Mixed report test", []testStep{
		{"./fixture", []string{"TestReady"}},
		{"ui", []string{"fixture.test.ts"}},
	}})
	execute := func(ctx context.Context, dir string, env, args []string) ([]byte, error) {
		if args[0] == "node" && args[1] == "--version" {
			return nil, errors.New("version unavailable")
		}
		if args[0] == "node" {
			require.Equal(t, "ui", dir)
			require.Equal(t, []string{"node", "node_modules/vitest/vitest.mjs", "run", "--reporter=verbose", "fixture.test.ts"}, args)
		}
		return successfulCommand(ctx, dir, env, args)
	}
	require.NoError(t, run([]string{"run", "-race", "fixture"}, io.Discard, io.Discard, execute))
	runs, err := os.ReadDir(reportsDir)
	require.NoError(t, err)
	require.Len(t, runs, 1)
	data, err := os.ReadFile(filepath.Join(reportsDir, runs[0].Name(), "report.json"))
	require.NoError(t, err)
	var report runReport
	require.NoError(t, json.Unmarshal(data, &report))
	require.Equal(t, "node --version: version unavailable", report.Toolchain["node --version"])
	require.Len(t, report.Cases, 1)
	require.Equal(t, "pass", report.Cases[0].Status)
	require.Len(t, report.Cases[0].Steps, 2)
	require.Equal(t, []string{"go", "test", "-race", "-mod=readonly", "-count=1", "-timeout=90s", "-json", "-run", "^(TestReady)$", "./fixture"}, report.Cases[0].Steps[0].Command)
	require.NotContains(t, report.Cases[0].Steps[1].Command, "-race")
}

func successfulCommand(_ context.Context, _ string, _ []string, args []string) ([]byte, error) {
	if args[1] == "test" {
		return []byte("{\"Action\":\"pass\",\"Test\":\"TestReady\"}\n"), nil
	}
	return []byte("fixture-output\n"), nil
}

func TestRunStepReportsLogAndCancellationErrors(t *testing.T) {
	step := testStep{"./fixture", []string{"TestReady"}}
	dir := t.TempDir()
	cannotLog := runStep(t.Context(), successfulCommand, step, nil, dir, false)
	require.Equal(t, "fail", cannotLog.Status)
	require.NotEmpty(t, cannotLog.Error)

	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	canceled := runStep(ctx, successfulCommand, step, nil, filepath.Join(dir, "case.log"), false)
	require.Equal(t, "fail", canceled.Status)
	require.Equal(t, context.Canceled.Error(), canceled.Error)
}
