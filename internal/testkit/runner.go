package testkit

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

type runReport struct {
	Revision       string            `json:"revision"`
	Dirty          bool              `json:"dirty_worktree"`
	FixtureVersion string            `json:"fixture_version"`
	TestkitSources map[string]string `json:"testkit_source_sha256"`
	StartedAt      time.Time         `json:"started_at"`
	Toolchain      map[string]string `json:"toolchain"`
	Cases          []caseResult      `json:"cases"`
}

type caseResult struct {
	Name   string       `json:"name"`
	Status string       `json:"status"`
	Steps  []stepResult `json:"steps"`
}

type stepResult struct {
	Directory  string   `json:"directory"`
	Command    []string `json:"command"`
	Status     string   `json:"status"`
	DurationMS int64    `json:"duration_ms"`
	Log        string   `json:"log"`
	Error      string   `json:"error,omitempty"`
}

type commandRunner func(ctx context.Context, dir string, env []string, args []string) ([]byte, error)

// Run executes the requested local test cases and writes progress to the given streams.
func Run(args []string, stdout, stderr io.Writer) error {
	return run(args, stdout, stderr, executeCommand)
}

func run(args []string, stdout, stderr io.Writer, execute commandRunner) error {
	if len(args) == 1 && args[0] == "list" {
		for _, c := range cases {
			fmt.Fprintf(stdout, "%-21s %s\n", c.name, c.description)
		}
		return nil
	}
	if len(args) == 0 || args[0] != "run" {
		return errors.New("usage: go run ./cmd/ocap-testkit list | run [-race] [case ...]")
	}
	names := args[1:]
	race := len(names) > 0 && names[0] == "-race"
	if race {
		names = names[1:]
	}
	selected, err := selectCases(names)
	if err != nil {
		return err
	}
	sources := make(map[string]string)
	for _, path := range []string{"cmd/ocap-testkit/main.go", "internal/testkit/runner.go", "internal/testkit/cases.go"} {
		data, err := os.ReadFile(path)
		if err != nil {
			return fmt.Errorf("run from the repository root: %w", err)
		}
		sources[path] = fmt.Sprintf("%x", sha256.Sum256(data))
	}
	env := testEnvironment()
	revision, err := commandOutput(execute, env, "git", "rev-parse", "HEAD")
	if err != nil {
		return err
	}
	status, err := commandOutput(execute, env, "git", "status", "--porcelain", "--untracked-files=normal")
	if err != nil {
		return err
	}
	report := runReport{
		Revision: revision, Dirty: status != "", FixtureVersion: fixtureVersion,
		StartedAt: time.Now().UTC(), Toolchain: map[string]string{}, TestkitSources: sources,
	}
	for _, tool := range [][]string{{"go", "version"}, {"go", "env", "-json", "CGO_ENABLED", "CC", "CGO_CFLAGS", "GOOS", "GOARCH"}, {"node", "--version"}} {
		version, err := commandOutput(execute, env, tool...)
		if err != nil {
			version = err.Error()
		}
		report.Toolchain[strings.Join(tool, " ")] = version
	}
	compiler, err := commandOutput(execute, env, "go", "env", "CC")
	if err == nil {
		version, err := commandOutput(execute, env, compiler, "--version")
		if err == nil {
			report.Toolchain["C compiler"] = strings.SplitN(version, "\n", 2)[0]
		}
	}
	runDir, err := makeRunDir(report.StartedAt)
	if err != nil {
		return err
	}
	failed := 0
	for _, c := range selected {
		result := caseResult{Name: c.name, Status: "pass"}
		for i, step := range c.steps {
			log := fmt.Sprintf("%s-%d.log", c.name, i+1)
			outcome := runStep(context.Background(), execute, step, env, filepath.Join(runDir, log), race)
			result.Steps = append(result.Steps, outcome)
			if outcome.Status == "fail" {
				result.Status = "fail"
				fmt.Fprintf(stderr, "%s: %s (%s)\n", c.name, outcome.Error, log)
			}
		}
		fmt.Fprintf(stdout, "%s %s\n", result.Status, c.name)
		if result.Status == "fail" {
			failed++
		}
		report.Cases = append(report.Cases, result)
	}
	path := filepath.Join(runDir, "report.json")
	if err := writeReport(path, report); err != nil {
		return err
	}
	fmt.Fprintln(stdout, path)
	if failed > 0 {
		return fmt.Errorf("%d of %d testkit cases failed", failed, len(selected))
	}
	return nil
}

const reportsDir = "testkit/runs"

func makeRunDir(start time.Time) (string, error) {
	if err := os.MkdirAll(reportsDir, 0o755); err != nil {
		return "", err
	}
	return os.MkdirTemp(reportsDir, start.Format("20060102T150405Z-"))
}

func writeReport(path string, report runReport) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	encoder := json.NewEncoder(file)
	encoder.SetIndent("", "  ")
	return errors.Join(encoder.Encode(report), file.Close())
}

func selectCases(names []string) ([]testCase, error) {
	if len(names) == 0 {
		return cases, nil
	}
	selected := make([]testCase, 0, len(names))
	byName := make(map[string]testCase, len(cases))
	for _, c := range cases {
		byName[c.name] = c
	}
	for _, name := range names {
		c, exists := byName[name]
		if !exists {
			return nil, fmt.Errorf("unknown or repeated case %q (go run ./cmd/ocap-testkit list)", name)
		}
		selected = append(selected, c)
		delete(byName, name)
	}
	return selected, nil
}

func testEnvironment() []string {
	var env []string
	for _, key := range []string{
		"PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA",
		"TEMP", "TMP", "TMPDIR", "GOCACHE", "GOMODCACHE", "GOPATH", "CC", "CXX", "CGO_CFLAGS", "CGO_CPPFLAGS", "CGO_CXXFLAGS", "CGO_LDFLAGS",
	} {
		if value, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+value)
		}
	}
	// Use installed dependencies and ignore per-user Go overrides. Standard
	// HTTP clients keep loopback access for fixtures and fail on external URLs.
	return append(env, "GOENV=off", "GOWORK=off", "GOTOOLCHAIN=local", "GOPROXY=off", "GOSUMDB=off",
		"HTTP_PROXY=http://127.0.0.1:1", "HTTPS_PROXY=http://127.0.0.1:1", "NO_PROXY=localhost,127.0.0.1,::1", "CI=true")
}

func commandOutput(execute commandRunner, env []string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	output, err := execute(ctx, ".", env, args)
	if err != nil {
		return "", fmt.Errorf("%s: %w", strings.Join(args, " "), err)
	}
	return strings.TrimSpace(string(output)), nil
}

func executeCommand(ctx context.Context, dir string, env []string, args []string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, args[0], args[1:]...)
	cmd.Dir, cmd.Env, cmd.WaitDelay = dir, env, 2*time.Second
	return cmd.CombinedOutput()
}

func runStep(ctx context.Context, execute commandRunner, step testStep, env []string, logPath string, race bool) (result stepResult) {
	start := time.Now()
	result = stepResult{Directory: ".", Status: "fail", Log: filepath.Base(logPath)}
	defer func() { result.DurationMS = time.Since(start).Milliseconds() }()
	if step.target == "ui" {
		result.Directory = "ui"
		result.Command = append([]string{"node", "node_modules/vitest/vitest.mjs", "run", "--reporter=verbose"}, step.tests...)
		for _, file := range step.tests {
			if _, err := os.Stat(filepath.Join("ui", file)); err != nil {
				result.Error = err.Error()
				return result
			}
		}
	} else {
		pattern := "^(" + strings.Join(step.tests, "|") + ")$"
		result.Command = []string{"go", "test"}
		if race {
			result.Command = append(result.Command, "-race")
		}
		result.Command = append(result.Command, "-mod=readonly", "-count=1", "-timeout=90s", "-json", "-run", pattern, step.target)
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	output, err := execute(ctx, result.Directory, env, result.Command)
	if logErr := os.WriteFile(logPath, output, 0o600); logErr != nil {
		result.Error = logErr.Error()
		return result
	}
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	if err == nil && step.target != "ui" {
		err = requireGoPasses(output, step.tests)
	}
	if err != nil {
		result.Error = err.Error()
		return result
	}
	result.Status = "pass"
	return result
}

func requireGoPasses(output []byte, tests []string) error {
	passed := make(map[string]bool, len(tests))
	for line := range bytes.SplitSeq(output, []byte("\n")) {
		var event struct{ Action, Test string }
		if json.Unmarshal(line, &event) == nil && event.Action == "pass" {
			passed[event.Test] = true
		}
	}
	for _, test := range tests {
		if !passed[test] {
			return fmt.Errorf("missing passing result for %s", test)
		}
	}
	return nil
}
