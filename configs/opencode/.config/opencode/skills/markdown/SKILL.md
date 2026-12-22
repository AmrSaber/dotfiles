---
name: markdown
description: Guidelines for writing/editing markdown files
---

## Guidelines
### Front Matter
Always create a front matter that contains:
- `description`: Describing what that md file is for
- `created-at`: The date at which this file was created
- `updated-at`: The date at which this file was updated

For dates in front matter, use format: "2026-06-21 12:30:50+00". Date is always in UTC format, and not the "+00" at the end to indicate UTC format. Any metadata about the document goes to the front-matter as well (e.g. ids, current status, remote link/id for published version, ...).

#### `frontmatter` CLI
If you're attempting and edit for only the front-matter prefer using `frontmatter` (Github: https://github.com/marad/frontmatter). Example usage:
```bash
# Print the whole front matter as YAML
frontmatter get file.md

# Print one field; use dots for nested fields
frontmatter get description file.md
frontmatter get meta.status file.md

# Set one or more fields; creates the front matter if the file has none
frontmatter set description="What this file is for" file.md
frontmatter set created-at="2026-06-21 12:30:50+00" updated-at="2026-06-21 12:30:50+00" file.md

# Set nested fields and typed values (numbers, booleans, arrays)
frontmatter set meta.status=draft meta.version=2 published=false tags=[a,b] file.md

# Delete fields, or the whole front matter when no field is given
frontmatter delete meta.status tags file.md
frontmatter delete file.md

# Bump updated-at to the current UTC time
frontmatter set updated-at="$(date -u '+%Y-%m-%d %H:%M:%S+00')" file.md

# Preview a change without writing the file
frontmatter set updated-at="2026-06-21 12:30:50+00" --dry-run file.md

# Exit codes: 0 success, 1 error, 2 field or front matter not found
frontmatter get published file.md || echo "missing"
```

If the tool is not installed, install it with the first that matches:
- If `bin` is installed, use it to install `frontmatter`
- If `go` is installed, use `go install ...`
- Else: do not install the CLI tool

## When to use me
- When asked to write/edit markdown files.
- Not to be used when reading markdown files.
- Do not actively update a markdown file you read just to add what's described here, unless asked by the user of course.
- IMPORTANT: NEVER USE FRONT MATTER WHEN WORKING WITH A README UNLESS ASKED BY THE USER
