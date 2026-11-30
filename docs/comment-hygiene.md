# Comment hygiene

Keep the reason a future edit could miss. Preserve compiler and build directives such as `//go:embed`, `//go:generate`, and `//go:build`, generated-file notices, lint directives, public help and examples, and API or schema semantics. Check who consumes the text before editing it. When a workaround is temporary, name the compatibility condition that allows removal.

- In Go, explain why the migration must finish reading candidate rows before touching disk or recording the schema version. The loop and `rows.Err()` already show how it works. See [operation.go](../internal/server/operation.go).
- In TypeScript, explain why a loader must distinguish an absent field from an explicit zero or false value. Assignments and types already show which fields are copied. Keep durable format rules in the [schema](../pkg/schemas) or [streaming contract](streaming-architecture.md).
- In workflow or shell files, retain dependencies such as job names used by downstream workflow triggers. Put operator recovery steps in the [runbook](operational-verification.md) and link to them where someone will need them.

## On-demand audits

Pin the revision and paths. Inventory Go comments with `go/parser` and `parser.ParseComments` and TypeScript comments and JSDoc with the TypeScript scanner/parser. Use a parser with comment support for configuration when available and record manual scope and limits otherwise. Keep generated code out of editorial cleanup unless its source also needs revision.

For comment-only Go edits, compare parsed syntax or formatted ASTs with comments omitted. Check directives and other text consumers separately. Compare physical comment lines, documentation-comment lines, and total lines before and after within the same scope and counting rules. Record retained context, relevant tests or builds, generated/help output checks where applicable, and any open verification. Judge the edit by whether maintainers can still recover the intent and whether verification passes.

See [Maintainer context](maintainer-context.md) for where decisions and open evidence belong.
