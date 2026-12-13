package agentdocs

import (
	"io/fs"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

const root = "../.."

func TestAgentAliases(t *testing.T) {
	for _, alias := range []struct{ link, target string }{
		{".claude", ".agents"},
		{"CLAUDE.md", "AGENTS.md"},
	} {
		t.Run(alias.link, func(t *testing.T) {
			link := filepath.Join(root, alias.link)
			info, err := os.Lstat(link)
			require.NoError(t, err)
			if runtime.GOOS == "windows" && info.Mode().IsRegular() {
				// Git writes the target as a text file in checkouts with symlinks disabled.
				data, err := os.ReadFile(link)
				require.NoError(t, err)
				require.Equal(t, alias.target, string(data))
				return
			}

			target, err := os.Readlink(link)
			require.NoError(t, err)
			require.Equal(t, alias.target, filepath.ToSlash(target))
			_, err = os.Stat(link)
			require.NoError(t, err)
		})
	}
}

var (
	nameLine     = regexp.MustCompile("(?m)^name: ([a-z0-9]+(?:-[a-z0-9]+)*)$")
	descLine     = regexp.MustCompile("(?m)^description: (.+)$")
	markdownLink = regexp.MustCompile(`\[[^\]\n]+\]\(([^()\s]+)\)`)
	headingLine  = regexp.MustCompile(`(?m)^#{1,6} +(.+)$`)
	nonSlug      = regexp.MustCompile(`[^\p{L}\p{N}_ -]`)
)

func TestAgentWorkflowDocs(t *testing.T) {
	repo := os.DirFS(root)
	files := []string{
		"AGENTS.md",
		"CONTRIBUTING.md",
		"docs/agent-workflows.md",
		"docs/comment-hygiene.md",
		"docs/context-evidence.md",
		"docs/maintainer-context.md",
		"docs/operational-verification.md",
		"docs/recording-recovery.md",
		"docs/streaming-architecture.md",
		"docs/testkit.md",
	}
	for _, pattern := range []string{".agents/agents/*.md", ".agents/skills/*/SKILL.md"} {
		matches, err := fs.Glob(repo, pattern)
		require.NoError(t, err)
		require.NotEmpty(t, matches, pattern)
		files = append(files, matches...)
	}

	for _, file := range files {
		t.Run(file, func(t *testing.T) {
			body, err := fs.ReadFile(repo, file)
			require.NoError(t, err)
			text := strings.ReplaceAll(string(body), "\r\n", "\n")
			if strings.HasPrefix(file, ".agents/") {
				name := strings.TrimSuffix(path.Base(file), ".md")
				if name == "SKILL" {
					name = path.Base(path.Dir(file))
				}
				checkMetadata(t, text, name)
			}
			for _, link := range markdownLink.FindAllStringSubmatch(text, -1) {
				checkLink(t, repo, file, link[1])
			}
		})
	}
}

func checkMetadata(t *testing.T, text, name string) {
	t.Helper()
	header, ok := strings.CutPrefix(text, "---\n")
	require.True(t, ok, "expected YAML frontmatter")
	header, body, ok := strings.Cut(header, "\n---\n")
	require.True(t, ok, "expected closing YAML frontmatter delimiter")
	require.NotEmpty(t, strings.TrimSpace(body))
	names := nameLine.FindAllStringSubmatch(header, -1)
	require.Len(t, names, 1, "expected a single lower-case name")
	require.Equal(t, name, names[0][1])
	require.LessOrEqual(t, len(name), 64)

	descriptions := descLine.FindAllStringSubmatch(header, -1)
	require.Len(t, descriptions, 1, "expected a single description")
	description, err := strconv.Unquote(descriptions[0][1])
	require.NoError(t, err, "quote the description for YAML")
	require.NotEmpty(t, strings.TrimSpace(description))
}

func checkLink(t *testing.T, repo fs.FS, file, link string) {
	t.Helper()
	target, err := url.Parse(link)
	require.NoError(t, err, link)
	if target.IsAbs() || target.Host != "" {
		return
	}

	dest := file
	if target.Path != "" {
		dest = path.Join(path.Dir(file), target.Path)
	}
	_, err = fs.Stat(repo, dest)
	require.NoError(t, err, "local link %q", link)
	if target.Fragment == "" || path.Ext(dest) != ".md" {
		return
	}

	body, err := fs.ReadFile(repo, dest)
	require.NoError(t, err)
	headings := headingLine.FindAllStringSubmatch(string(body), -1)
	require.Condition(t, func() bool {
		for _, heading := range headings {
			slug := nonSlug.ReplaceAllString(strings.ToLower(strings.TrimSpace(heading[1])), "")
			if strings.ReplaceAll(slug, " ", "-") == target.Fragment {
				return true
			}
		}
		return false
	}, "missing heading for link %q", link)
}
