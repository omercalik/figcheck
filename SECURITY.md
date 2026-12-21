# Handling private data

Use a design and a page that you are authorized to inspect. Prefer a local demo with synthetic content when reproducing an issue.

## What stays on disk

- The cache stores Figma responses and exported images. Use a private directory for `FIGCHECK_CACHE_DIR`. Run `node src/cli.ts cache info` to check the current location.
- Specifications and contracts can include layer names, text, component mappings, file keys and node IDs. Asset exports contain the original graphics.
- Verification reports include design references, the page path, selectors, measurements and image paths. Screenshots retain visible content. A pixel mask changes the score only.
- Optional local usage statistics record the subcommand, a standard caller label, time, outcome, counts and estimates. New entries omit argument values and error details. Existing logs and manual notes can still contain private data.

## Before sharing

1. Store credentials in the environment. Do not paste access tokens into commands, screenshots, commits or tickets.
2. Use `.figcheck/` for output inside this checkout. For other output locations, review the ignore rules in the relevant repository.
3. Check the actual staged files, including test data, logs, generated images and design links. Review any history that will be published.
4. Reproduce the issue with invented identifiers and text. Share the smallest example that demonstrates it.

Treat terminal output as private when working with a real design. The CLI can print design content, file paths and errors. The `--offline` flag controls Figma requests only. A browser can still contact resources loaded by the page.

If you expose a token, revoke or rotate it promptly. Use a private reporting channel for sensitive issues and avoid posting private designs in public discussions.
