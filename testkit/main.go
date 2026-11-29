package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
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

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 1 && args[0] == "list" {
		for _, c := range cases {
			fmt.Printf("%-21s %s\n", c.name, c.description)
		}
		return nil
	}
	if len(args) == 0 || args[0] != "run" {
		return errors.New("usage: go run ./testkit list | run [case ...]")
	}
	selected, err := selectCases(args[1:])
	if err != nil {
		return err
	}
	if _, err := os.Stat("testkit/cases.go"); err != nil {
		return errors.New("run from the repository root")
	}
	env := testEnvironment()
	revision, err := commandOutput(env, "git", "rev-parse", "HEAD")
	if err != nil {
		return err
	}
	status, err := commandOutput(env, "git", "status", "--porcelain", "--untracked-files=normal")
	if err != nil {
		return err
	}
	report := runReport{
		Revision: revision, Dirty: status != "", FixtureVersion: fixtureVersion,
		StartedAt: time.Now().UTC(), Toolchain: map[string]string{}, TestkitSources: map[string]string{},
	}
	for _, path := range []string{"testkit/main.go", "testkit/cases.go"} {
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		report.TestkitSources[path] = fmt.Sprintf("%x", sha256.Sum256(data))
	}
	for _, tool := range [][]string{{"go", "version"}, {"go", "env", "-json", "CGO_ENABLED", "CC", "CGO_CFLAGS", "GOOS", "GOARCH"}, {"node", "--version"}} {
		version, err := commandOutput(env, tool[0], tool[1:]...)
		if err != nil {
			version = err.Error()
		}
		report.Toolchain[strings.Join(tool, " ")] = version
	}
	compiler, err := commandOutput(env, "go", "env", "CC")
	if err == nil {
		version, err := commandOutput(env, compiler, "--version")
		if err == nil {
			report.Toolchain["C compiler"] = strings.SplitN(version, "\n", 2)[0]
		}
	}
	const reportsDir = "testkit/runs"
	if err := os.MkdirAll(reportsDir, 0o755); err != nil {
		return err
	}
	runDir, err := os.MkdirTemp(reportsDir, report.StartedAt.Format("20060102T150405Z-"))
	if err != nil {
		return err
	}
	failed := 0
	for _, c := range selected {
		result := caseResult{Name: c.name, Status: "pass"}
		for i, step := range c.steps {
			log := fmt.Sprintf("%s-%d.log", c.name, i+1)
			outcome := runStep(step, env, filepath.Join(runDir, log))
			result.Steps = append(result.Steps, outcome)
			if outcome.Status == "fail" {
				result.Status = "fail"
				fmt.Fprintf(os.Stderr, "%s: %s (%s)\n", c.name, outcome.Error, log)
			}
		}
		fmt.Printf("%s %s\n", result.Status, c.name)
		if result.Status == "fail" {
			failed++
		}
		report.Cases = append(report.Cases, result)
	}
	data, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		return err
	}
	path := filepath.Join(runDir, "report.json")
	if err := os.WriteFile(path, append(data, '\n'), 0o600); err != nil {
		return err
	}
	fmt.Println(path)
	if failed > 0 {
		return fmt.Errorf("%d of %d testkit cases failed", failed, len(selected))
	}
	return nil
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
			return nil, fmt.Errorf("unknown or repeated case %q (go run ./testkit list)", name)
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

func commandOutput(env []string, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = env
	output, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("%s %s: %w", name, strings.Join(args, " "), err)
	}
	return strings.TrimSpace(string(output)), nil
}

func runStep(step testStep, env []string, logPath string) (result stepResult) {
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
		result.Command = []string{"go", "test", "-mod=readonly", "-count=1", "-timeout=90s", "-json", "-run", pattern, step.target}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, result.Command[0], result.Command[1:]...)
	cmd.Dir, cmd.Env, cmd.WaitDelay = result.Directory, env, 2*time.Second
	output, err := cmd.CombinedOutput()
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
