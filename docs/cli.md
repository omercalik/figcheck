# CLI reference

[Overview](../README.md) · [First comparison](../README.md#compare-your-own-design) · [Data handling](../SECURITY.md)

Figcheck is a local command-line tool for comparing a Figma design with a rendered interface. It extracts layout and typography, compares two design states and checks a web page in Chromium. You can inspect individual components, DOM matches and pixel differences.

| Command | Result |
| --- | --- |
| `outline` | A list of frames, sections and their dimensions |
| `spec` | A compact design description and an optional JSON contract |
| `diff` | Changes between two states, including changes inside repeated rows |
| `assets` | Deduplicated SVG and PNG exports with a manifest |
| `verify` | Layout, text and style findings, screenshots and regional pixel comparisons |
| `cache` | Local cache information and cleanup |

## Setup

Use Node.js 24 and npm. Run all commands in this guide from the project root.

```sh
npm ci
node src/cli.ts help
```

For browser verification and the full test suite, install the Chromium version for the local Playwright dependency.

```sh
npx playwright-core install chromium
```

For online requests, set `FIGMA_ACCESS_TOKEN` in the process environment or the Windows User environment. Use a [Figma token](https://developers.figma.com/docs/rest-api/authentication/) with read access to the selected file. Keep the token out of command-line arguments and version control. A complete offline replay needs no token.

## Command examples

Replace the placeholders with a frame or section link and adapt the selector to your page. Run these examples from the repository root. The sample output directories are ignored by this repository.

```sh
node src/cli.ts outline "<section-url>" --depth 2
node src/cli.ts spec "<frame-url>" --only "Toolbar" --geometry --out .figcheck/toolbar.txt --contract .figcheck/toolbar.json
node src/cli.ts diff "<base-url>" 123:456 --only "Toolbar"
node src/cli.ts assets "<frame-url>" --only "Close" --icons-only --out .figcheck/assets
node src/cli.ts verify "<frame-url>" --app "http://localhost:3010/view" --selector "#screen" --out .figcheck/check
node src/cli.ts cache info
```

Figma references accept a URL with a node ID or `fileKey:nodeId`. A bare target ID in `diff` uses the base file. Unknown options, duplicates, empty values and incompatible options stop the command. Run any subcommand with `--help` for the available flags.

Optional launchers live in `shim/`. Set `FIGCHECK_HOME` to the directory containing `src/cli.ts`. The shell launcher defaults to `$HOME/projects/figcheck`. The Windows launcher source checks the parent of the executable and then the current user's `projects/figcheck` directory.

**Keep outputs private.** Contracts contain design IDs and text. Reports can contain selectors, page paths and component names. Screenshots and asset exports can include confidential content even when a mask excludes an area from the score. See [Handling private data](../SECURITY.md) before sharing examples or logs.

## Selection and extraction

- `--only` accepts an exact name, node ID, or a full visible layer path such as `Screen > Toolbar > Save`. Names and paths ignore case. Separate multiple selections with commas inside a quoted argument. Use IDs for repeated names, or names containing a comma. Missing, ambiguous, duplicate and nested selections are rejected before extraction. A scoped `diff` reports a region present on only one side as added or removed.
- By default, Figcheck replaces nested component instances whose names end in `/Navbar` or `/Footer` with a reference. For example, `Library/Navbar` matches. Names are case-sensitive. Regular frames, plain names such as `Footer` and explicitly selected regions stay expanded. Use `--collapse "Name,Other"` to supply exact names or `--no-collapse-chrome` to expand shared components. `spec` reads component aliases from `figma-map.json` or `--map <file>`.
- `spec` compresses repeated items with compatible styles. A changed font weight, radius, stroke, opacity or spacing breaks the repeated pattern. `--geometry` retains wrappers and prints IDs and bounds relative to the selected root. The JSON contract and state diff use the uncompressed layers.
- `diff` compares dimensions including Auto Layout and text, parent-relative position, order, component references and extracted styles. A scoped diff also reports changes in the selected layer's parent offset within its frame. Moving the whole frame on the canvas has no effect. Identical extracted properties give no guarantee about graphic pixels or vector paths. Repeated sibling names use index-based comparison.
- `assets` downloads deduplicated SVG and PNG files, including image-filled rectangles. `--icons-only` selects graphics up to 32 × 32 px. `manifest.json` maps successful IDs to files. `asset-report.json` records the design version, counts, duplicate IDs and failed IDs with reasons. Partial export keeps successful files and returns exit code 2.

## Verification

```sh
node src/cli.ts verify "<frame-url>" --app "http://localhost:3010/view" --only "Settings" --selector "#panel" --out .figcheck/panel
node src/cli.ts verify "<panel-url>" --app "http://localhost:3010/view" --viewport 1440x1024 --selector "#panel" --out .figcheck/panel
node src/cli.ts verify "<frame-url>" --app "http://localhost:3010/view" --regions "Toolbar,123:456" --mask "123:789" --region-size 128 --max-diff 15 --max-region-diff 15 --widths 1280,1536,1920 --out .figcheck/screen
node src/cli.ts verify "<frame-url>" --app "http://localhost:3010/view" --dynamic "Chart,123:789" --out .figcheck/review
```

Use one visible, nonempty CSS target. The default selector is `body`. For `verify`, `--only` selects exactly one Figma layer. The enclosing frame sets the browser viewport. The selected layer sets the contract origin and reference PNG bounds. When the URL points directly to a panel, use `--viewport WIDTHxHEIGHT` for its containing screen. `--wait` adds a delay in milliseconds after the page settles (default 1500). See [Waiting for data](#waiting-for-data) if the content arrives later. Chromium takes DOM readings and screenshots without granting user activation. Finite animations advance to their end and looping animations are canceled inside this browser session. JavaScript timers and live data can still vary.

### Explicit bindings

If several controls look alike, bind the layer to a single element with `data-figma-id` or `data-figma-name`. Prefer IDs for repeated names. To keep design metadata outside your markup, save a JSON map in `.figcheck/layers.json`.

```json
{
  "1:3": "#report > button"
}
```

Keys can be layer IDs, full paths or unique names. The selector must identify one visible element inside the verification target. Use the IDs from your own contract when adapting this example.

```sh
node src/cli.ts verify "<frame-url>" --app "http://localhost:3000" --selector "#report" --layer-map .figcheck/layers.json --out .figcheck/check
```

### Waiting for data

A fixed delay is too short if the backend answers slowly. Use `--wait-for <css>` to wait until at least one element that matches the selector is visible.

```sh
node src/cli.ts verify "<frame-url>" --app "http://localhost:3000" --selector "#report" --wait-for "#report .alarm-row" --out .figcheck/check
```

- Select an element that exists only after the data arrives, not a container that the page renders empty.
- To wait for two elements, use `:has()`, for example `#report:has(.alarm-row):has(.chart)`. To wait for the third row, use `.alarm-row:nth-child(3)`.
- The `--wait` delay starts after the element is visible. The wait does not grant user activation.
- If no element is visible within 30 seconds, the command stops with exit code 2 and does not capture the page.

### Accepting known differences

An approved screen can still differ from its design frame. Use `--baseline <report.json>` to accept the differences in one completed report. The command then fails only on new differences.

```sh
node src/cli.ts verify "<frame-url>" --app "http://localhost:3000" --selector "#report" --version <id> --out .figcheck/check --baseline .figcheck/accepted/report.json
```

1. Run `verify` without `--baseline` and review every failure.
2. Copy `<out>/runs/<run-id>/verify-report.json` to a private path, for example `.figcheck/accepted/report.json`.
3. Add `--baseline` with that path to later runs. Use the same test data and UI state.

- A layer, style or text failure is known only if the baseline has the same issue with the same values on the same layer. A changed value is a new difference, including a smaller one. Generated class names in selectors have no effect.
- A failed tile, named region or global score is known if it is at most 5 percentage points above the baseline value. The same margin applies if that area passed in the baseline. It allows for moving content between captures, so a smaller increase stays undetected.
- Known failures keep the level `FAIL` and get `known: true`. `summary.fail` counts all failures. `baseline` contains the accepted run ID and the numbers of known and new failures. Recommendations omit known failures. Text output keeps known visual failures and omits the others. Use `--all-findings` to print them all.
- The Figma file, frame, layer, design version, viewport and selector must match the baseline. A mismatch returns exit code 2. Pin the design with `--version`.
- `--baseline` refuses `<out>/verify-report.json` because every run overwrites that file.
- A capture before the data arrives shows new differences. Use [`--wait-for`](#waiting-for-data) to prevent this.
- A Figcheck update can change a rule or the text of an issue. Accept a new report after an update.

### DOM and layer reports

- `layerMatching.matches` contains unique DOM matches. Automatic matches use text, structure, geometry, accessible names and nearby matched parents. `combinedText` records direct labels rendered by their own control. A separate text element is unnecessary for these checks.
- For an unpainted wrapper, the verifier follows a single chain of visible children whose four edges agree with the wrapper within 1 px. It can take styles from a nested control or text element. The wrapper keeps its original selector, geometry and DOM match. `styleSource` gives the control selector, DOM index and the original wrapper issues. Competing full-size children, independent bindings, padding or paint on the wrapper prevent delegation. A gap also prevents delegation unless the wrapper has only one visible flex item. Opacity includes each sampled element in the chain. A direct label of the same control can still own its text match. Recommendations for nested padding and gap issues point to the control.
- `measuredGroups` contains bounds derived from two or more distinct sibling elements when their Figma children fill the group. A transparent group can also be measured from a single same-size label. The inferred DOM element must have the same text and align within 1 px. Its fill or nonzero padding must match the inner label. Only the label owns the DOM match and its style checks. The report lists child IDs, bounds, deltas, unchecked styles and any flattened parent. A difference over 4 px fails. A group within tolerance still carries a warning because its own styles cannot be checked. A group with missing children or unoccupied edges stays unresolved.
- `commonShifts` groups equal horizontal and vertical position errors only when parentage also agrees in the DOM. Each affected match retains its original deltas and all issues. Independent size, text and style findings stay visible. Use `--all-findings` to print all failures.
- `coveragePercent` counts unique matches divided by contract layers. `conformancePercent` counts matches and combined labels without layer issues divided by contract layers. Measured groups count toward neither metric. The four counts for matches, combined text, measured groups and unmatched layers sum to the total. An unmatched layer can indicate missing UI, different content or an unsupported structure.
- Text positions follow the horizontal alignment in the design. Centered text compares centers and right-aligned text compares right edges. Other text compares left edges. `deltas` always contains the differences between the original bounds.
- For stacked fills or strokes, the topmost opaque paint supplies the color. A translucent paint above it is not included in the color.
- The verifier checks root dimensions and spacing, colors, opacity, borders, radius, padding, gaps, static labels, visible media content and typography. It uses rendered font names where available. A CSS line height of `normal` has no numeric value and triggers a warning when needed. A potentially covered root fill is a warning. A media match alone cannot prove the artwork is correct.
- `--widths` retains the original height. It checks visibility of the target and explicit bindings, overflow and clipping. Lost static labels are warnings because breakpoint layouts can differ. Use a separate verification for each design frame when you need full visual comparisons at multiple sizes.

### Reading the recommendations

1. Start with the first five component recommendations. `--all-findings` prints every group and the full findings. The JSON always includes all `recommendations`. Grouping uses the nearest Figma component definition, action and priority. Without a component ID it uses the instance or layer ID. Each group has instance IDs, layer IDs, zero-based indexes into `findings` and one example with the available selector and evidence.
2. `FIX` covers binding errors, layout problems and well-supported mismatches. `INSPECT` calls for checking a match, UI state, group or image. `REVIEW` calls out styles with identical local pixels or a visible border. Recommendation priorities do not decide the exit code. A shared offset points to the parent first. Inspect the original findings for independent child issues.
3. Check `confidence` and `confidenceReason` on matches and combined labels. The selected root, layer map and explicit ID bindings have high confidence in identity. A candidate within 0.03 of the selected score or a stronger competing candidate on either side lowers confidence. Name-only matches otherwise get medium confidence. Inferred matches below 0.65 score or 0.20 overlap get low confidence. Non-media matches with at least 0.90 score and 0.80 overlap get high confidence. Other inferred matches get medium confidence. `layerMatching.summary.confidence` counts direct and combined matches. Confidence describes identity only. It does not suppress failures.
4. For uncertain matches, use a unique `--layer-map` entry and compare again. With `--no-visual` the report still includes confidence, nested styles and recommendations. No pixel-based changes to findings occur in this mode.

### Pixels and artifacts

The default global limit is 15%. Each 128 × 128 tile, including clipped edge tiles, and each named `--regions` entry uses `--max-region-diff` (defaults to the global limit). Percentages use the unrounded count of different pixels. An exceeded limit or unequal image dimensions fails the visual check. `visual.globalStatus`, `visual.status`, `sizeMismatch`, `tiles` and `regions` expose the decisions separately. The pixel matcher ignores antialiasing with a per-pixel threshold of 0.15.

`--regions` and `--mask` accept contract IDs, names or paths. Dynamic text can be selected by ID. Overlapping masks are counted once and excluded only from pixel scores. The JSON includes masked counts and percentage. A fully masked named region is marked `MASKED`. Masking the entire comparison is an error. Masks do not redact the original screenshots. Keep output local when data is sensitive.

#### Local pixel evidence

`visual.layerEvidence` reports the rectangle enclosing the design and DOM bounds for each layer with issues, including measured groups. Unmatched layers use their design bounds. Join `id` to `figmaId`. The status is `identical` for equal RGBA bytes, `below-threshold` for raw differences ignored by the visual matcher, `changed` for counted differences, `partial` for clipped or partly masked rectangles and `unavailable` for zero comparable pixels. Nearby content can affect a rectangle. A local difference by itself does not prove which style caused it.

Pixel evidence can move a finding from FAIL to WARN only when both images have the same dimensions, the design image is versioned and the rectangle is complete and unmasked.

- For a single arrow or caret matched by text and geometry, the only issue must be the font family. Low confidence and explicit bindings are excluded. The combined box must fit within 32 × 32 px, with centers within 1 px on each axis. The expected ink must appear in both images and cover less than half the area. Each pixel of that color must have a counterpart within 1 px on both axes. At most 3 pixels and at most 3% of the area can differ. This leaves ordinary text and visual thresholds unchanged.
- For an inferred container, a missing 1 px CSS border may be drawn by another mechanism. One of these two checks must pass.

- **Same border pixels.** The design and DOM bounds are equal. The reference border color covers at least half of each side with a distinct inner surface. Every reference pixel of that color on the perimeter matches exactly. The report records the counts in `border`.
- **Line around the element.** In the app, the design border color fills the pixels directly outside all four sides of the DOM bounds, with a distinct inner surface. A grid gap or a neighbor can draw this line. The report records the result in `outlineVisible`.

The report records the reviewed issues in `pixelReview`. Other issues on the same finding still fail. Raw layer issues and conformance remain available even when the finding is a warning.

#### Grid borders

For a complete, unmasked rectangular grid of at least two rows and two columns, Figcheck checks the 1 px gutters against the reference. Each cell must have a distinct inner surface. If the reference has an outer frame, the implementation lacks that frame and all internal dividers are intact, the terminal groups the perimeter failures by grid. The report keeps each cell in `findings` with its `grid` identifier. Use `--all-findings` for the individual rows. Counts, exit status and baseline comparisons still use each original finding. A broken internal divider gets a separate failure. Masks, explicit bindings, unrelated style issues and irregular grids prevent this grouping.

#### Changing content

`visual.dynamic` estimates how many changed pixels fall within clock, number, identifier, counter and signal areas. Each area gives its ID, reason and pixel counts. `--dynamic` adds design regions by ID, name or path. It accepts the same keys as `--regions` and requires visual comparison. The combined counts exclude masks and count overlapping areas once. Individual areas can overlap. `otherDiffPercent` reports the difference outside those areas or `null` if no pixels remain. Tiles and named regions include `dynamicDiffPixels`.

These hints describe locations. They do not prove why the pixels changed. No pixels are excluded automatically, all visual thresholds still apply and static label checks stay active. Compare the same UI state and data where possible. Use `--mask` only for an intentional exclusion.

#### Signal coverage

For a versioned, equal-size visual check, Figcheck also inspects wide signal graphics with a known opaque color. A signal must be at least 60 px wide and at least as wide as it is tall. Its name or path must identify a waveform, trace, series or sparkline. A manual `--dynamic` selection alone does not enable this check. A mask or clipped bounds skip the affected area.

`visual.dynamic.areas[].signal` counts columns containing the expected ink (within 24 levels per RGB channel). The reference must span at least half the width and occupy at most a third of the pixels. Otherwise the evidence is inconclusive. The implementation fails if it spans less than a quarter of those reference columns or fills more than a third of the box. This checks coverage only. It does not validate sample values, prove motion or distinguish a late draw from a missing graphic. Wait for the chart to finish drawing before capture.

Signal failures are independent of the global pixel score and of existing unmatched layers. A baseline that accepted a missing DOM match does not accept a newly blank signal. Inspect the drawing and data before accepting a new report.

Read `<out>/verify-report.json` for the current status, run ID and `artifactDir`. Each invocation publishes `running` followed by `passed`, `differences` or `error`. The directory `<out>/runs/<run-id>/` contains the report, contract and any images produced by that run. `compare.png` shows Figma, implementation and diff. `regions.png` marks failed areas in red and exclusions in blue. `--no-visual` skips image export and comparison. Earlier runs stay separate. The default output directory is `.figcheck-verify`.

| Exit | Meaning |
| ---: | --- |
| 0 | Command completed. Verification had no failing checks, or no new ones with `--baseline`. |
| 1 | Verification completed with design differences. With `--baseline`, at least one is new. |
| 2 | Invalid input, missing references, incomplete asset export or an execution error. |

## Cache and reproducibility

- `--version <id>` pins a design. The same-file diff, image requests and assets use the version from the node response. Scoped PNGs use absolute bounds. The report includes the frame ID, source version, modification date, cache status and image source.
- Unpinned node data and PNGs normally expire after an hour. An exact version can reuse a matching node entry. Use `--refresh` for a new request or `--offline` for a cached replay regardless of age. `--offline` applies to Figma only. The app can still make requests. Asset export requires a network connection.
- Only PNGs fetched with a version parameter are stored as `-pinned-v<version>.png`. Older images, including those with a version-like filename, can be replayed offline with a `legacy-unverified` warning.
- The default cache lives under `%LOCALAPPDATA%/figcheck/cache` on Windows and `~/.cache/figcheck` elsewhere. A custom `FIGCHECK_CACHE_DIR` uses its own `figcheck-v1` subdirectory. Check the active path with `node src/cli.ts cache info`. The command `node src/cli.ts cache clear` removes recognized cache files and skips symlinks.
- Fresh installations do not create a usage log by default. To enable local statistics, set `FIGCHECK_USAGE_REPORT` to a private file path. Existing installations continue to append to a pre-existing `USAGE-REPORT.md` in the installation directory. Set `FIGCHECK_NO_LOG=1` to disable both modes. Earlier reports can contain full command lines and have not been rewritten.

## Development checks

Run `npm run typecheck` and `npm test`. Tests use local fixtures, mocked Figma responses and Chromium. They require no Figma access token.
