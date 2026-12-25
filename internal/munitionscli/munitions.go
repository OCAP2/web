// Package munitionscli implements the `ocap-webserver munitions` subcommands for
// importing ClassDumper.VR dumps, deduplicating munitions-catalogs/*, and
// inspecting resolved blast radii without external tools.
package munitionscli

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/OCAP2/web/internal/munitions"
)

const defaultCatalogDir = "munitions-catalogs"

// Run executes `ocap-webserver munitions <subcommand> [flags]` and returns the exit code.
func Run(args []string) int {
	return run(args, os.Stdout, os.Stderr)
}

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		printUsage(stdout)
		return 0
	}
	switch args[0] {
	case "sync", "merge", "build":
		return runSync(args[1:], stdout, stderr)
	case "import", "extract":
		return runImport(args[1:], stdout, stderr)
	case "inspect", "lookup":
		return runInspect(args[1:], stdout, stderr)
	case "-h", "--help", "help":
		printUsage(stdout)
		return 0
	default:
		fmt.Fprintf(stderr, "munitions: unknown subcommand %q\n\n", args[0])
		printUsage(stderr)
		return 2
	}
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, "ocap-webserver munitions — manage optional Arma 3 munitions catalogs")
	fmt.Fprintln(w)
	fmt.Fprintln(w, "Usage:")
	fmt.Fprintln(w, "  ocap-webserver munitions sync [--dir munitions-catalogs] [--explosives=true] [--ballistics=true]")
	fmt.Fprintln(w, "  ocap-webserver munitions import -o <out.json> [--explosives=true] [--ballistics=true] <input...>")
	fmt.Fprintln(w, "  ocap-webserver munitions inspect [--dir munitions-catalogs] <query>")
	fmt.Fprintln(w)
	fmt.Fprintln(w, "Subcommands:")
	fmt.Fprintln(w, "  sync     Read all files in the catalog folder, deduplicate them, and write catalog.merged.json")
	fmt.Fprintln(w, "  import   Extract a slim munitions catalog JSON from one or more ClassDumper dumps or catalogs")
	fmt.Fprintln(w, "  inspect  Look up a munition by ammo class, magazine, display name, or icon")
}

func runSync(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("munitions sync", flag.ContinueOnError)
	fs.SetOutput(stderr)
	dir := fs.String("dir", defaultCatalogDir, "Directory containing munitions catalog or dump files")
	explosives := fs.Bool("explosives", true, "Include explosive munitions blast metadata")
	ballistics := fs.Bool("ballistics", true, "Include bullet and munition ballistic velocity metadata")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	opts := munitions.Options{
		IncludeExplosives: *explosives,
		IncludeBallistics: *ballistics,
	}
	cat, err := munitions.LoadAndSyncDirWithOptions(*dir, opts)
	if err != nil {
		if cat != nil && errors.Is(err, munitions.ErrCacheWrite) {
			fmt.Fprintf(stderr, "munitions sync: warning: %v\n", err)
			fmt.Fprintf(stdout, "Merged %d explosives and %d ballistics from %d source(s) (cache not written)\n",
				cat.MunitionCount, cat.BallisticCount, cat.SourceCount)
			return 0
		}
		fmt.Fprintf(stderr, "munitions sync: %v\n", err)
		return 1
	}

	if cat.MunitionCount == 0 && cat.BallisticCount == 0 {
		fmt.Fprintf(stdout, "No munitions found in %s (defaults will be used).\n", *dir)
		return 0
	}
	fmt.Fprintf(stdout, "Synced %d explosives and %d ballistics from %d source(s) into %s\n",
		cat.MunitionCount, cat.BallisticCount, cat.SourceCount, filepath.Join(*dir, munitions.MergedCatalogFilename))
	return 0
}

func runImport(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("munitions import", flag.ContinueOnError)
	fs.SetOutput(stderr)
	outPath := fs.String("o", "", "Output path for the slim munitions catalog JSON")
	explosives := fs.Bool("explosives", true, "Include explosive munitions blast metadata")
	ballistics := fs.Bool("ballistics", true, "Include bullet and munition ballistic velocity metadata")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	inputs := fs.Args()
	if len(inputs) == 0 {
		fmt.Fprintln(stderr, "munitions import: provide at least one input file (.rpt, dump text, or catalog JSON)")
		return 2
	}
	if strings.TrimSpace(*outPath) == "" {
		fmt.Fprintln(stderr, "munitions import: -o <output.json> is required")
		return 2
	}

	parsed := make([]*munitions.ParseResult, 0, len(inputs))
	for _, path := range inputs {
		res, err := munitions.ParseFile(path)
		if err != nil {
			fmt.Fprintf(stderr, "munitions import: %s: %v\n", path, err)
			return 1
		}
		parsed = append(parsed, res)
	}

	opts := munitions.Options{
		IncludeExplosives: *explosives,
		IncludeBallistics: *ballistics,
	}
	cat := munitions.MergeWithOptions(parsed, opts)
	if err := munitions.WriteCatalog(*outPath, cat); err != nil {
		fmt.Fprintf(stderr, "munitions import: write %s: %v\n", *outPath, err)
		return 1
	}

	fmt.Fprintf(stdout, "Wrote %d explosives and %d ballistics from %d source(s) to %s\n",
		cat.MunitionCount, cat.BallisticCount, cat.SourceCount, *outPath)
	return 0
}

func runInspect(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("munitions inspect", flag.ContinueOnError)
	fs.SetOutput(stderr)
	dir := fs.String("dir", defaultCatalogDir, "Directory containing munitions catalog files")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() == 0 {
		fmt.Fprintln(stderr, "munitions inspect: provide a query (ammo class, magazine, display name, or icon)")
		return 2
	}
	query := strings.Join(fs.Args(), " ")

	cat, err := munitions.LoadDir(*dir)
	if err != nil {
		fmt.Fprintf(stderr, "munitions inspect: %v\n", err)
		return 1
	}

	entry, ok := cat.Resolve(query, query, query)
	ballistic, bOK := cat.ResolveBallistic(query, query, query, query)
	if !ok && !bOK {
		fmt.Fprintf(stdout, "No catalog match for %q (defaults will be used).\n", query)
		return 0
	}

	if ok {
		fmt.Fprintf(stdout, "Ammo:         %s\n", entry.Ammo)
		if entry.DisplayName != "" {
			fmt.Fprintf(stdout, "Name:         %s\n", entry.DisplayName)
		}
		fmt.Fprintf(stdout, "Category:     %s\n", entry.Category)
		if entry.Simulation != "" {
			fmt.Fprintf(stdout, "Simulation:   %s\n", entry.Simulation)
		}
		fmt.Fprintf(stdout, "Core radius:  %.1fm (indirectHitRange=%.1fm, indirectHit=%.1f)\n",
			entry.CoreRadius, entry.IndirectHitRange, entry.IndirectHit)
		fmt.Fprintf(stdout, "Blast radius: %.1fm\n", entry.BlastRadius)
		if entry.FragRadius > 0 {
			fmt.Fprintf(stdout, "Frag radius:  %.1fm\n", entry.FragRadius)
		}
		if len(entry.Tags) > 0 {
			fmt.Fprintf(stdout, "Tags:         %s\n", strings.Join(entry.Tags, ", "))
		}
		if len(entry.Magazines) > 0 {
			fmt.Fprintf(stdout, "Magazines:    %s\n", strings.Join(entry.Magazines, ", "))
		}
	}
	if bOK {
		effSpeed := ballistic.EffectiveSpeed(query, query)
		fmt.Fprintf(stdout, "Ballistic:    %s (initSpeed=%.1f m/s, airFriction=%.5f)\n",
			ballistic.Ammo, effSpeed, ballistic.AirFriction)
		if len(ballistic.Weapons) > 0 {
			fmt.Fprintf(stdout, "Weapons:      %s\n", strings.Join(ballistic.Weapons, ", "))
		}
	}
	return 0
}
