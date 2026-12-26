<h1 align="center">Figcheck</h1>

<p align="center">
  Compare a Figma frame with a running web page.<br>
  Find the DOM element behind a visual difference.
</p>

<p align="center">
  <a href="#try-it-locally">Quick start</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="docs/cli.md">CLI reference</a> ·
  <a href="#read-the-report">Report format</a> ·
  <a href="SECURITY.md">Privacy</a> ·
  <a href="LICENSE">MIT license</a>
</p>

![A synthetic analytics card, its implementation with a narrower teal button, and the pixel diff highlighting the button in red](docs/demo.png)

<p align="center"><sub>Reference · Chromium rendering · Pixel diff &nbsp;—&nbsp; actual output from the offline demo</sub></p>

**A small change can disappear in a page-wide score.** In this example, only 4.74% of the card changed. Inside the button, 90.31% of the pixels changed. The global check passed, but the region failed. Figcheck traced the difference to `#report > button`.

| Property | Design | Browser |
| --- | ---: | ---: |
| Width | 144 px | 112 px |
| Left edge | 248 px | 280 px |
| Background | `#7054ef` | `#057c7a` |

Figcheck is a TypeScript CLI. It reads layer data from the Figma REST API, measures the rendered page with Playwright and compares screenshots at the frame, tile and component levels. You get a terminal summary, a JSON report and the images behind each comparison.

## Try it locally

Use **Node.js 24**, npm and Git. Run these commands from a terminal.

```sh
git clone https://github.com/omercalik/figcheck.git
cd figcheck
npm ci
npx playwright-core install chromium
npm run demo
```

The [demo](examples/demo.ts) runs locally with a synthetic design and a [small HTML page](examples/card.html). It needs no Figma account, token or development server. The demo succeeds when Figcheck detects the intentional regression in the button.

Run the same check with the original button.

```sh
npm run demo -- --fixed
```

The corrected version should have zero changed pixels. Both runs keep their own artifacts in `.figcheck/demo/runs/`. Pixel percentages can vary slightly with font rendering.

## Benchmarks

Across 13 design selections, the output of `spec` contained **97.74% fewer tokens** than the same layers in minified Figma JSON. That saved **2,697,131 tokens** of context in one pass with `o200k_base`. Figcheck extracts a subset of the design data, so use the original JSON when you need every property.

| Task | Observed result |
| --- | --- |
| Give a coding assistant a compact UI spec | 2,759,417 → 62,286 tokens across 13 selections |
| Include layer IDs, positions and dimensions | 182,955 tokens with `--geometry`, a 93.37% reduction |
| Catch small visual differences | 9 of 13 comparisons passed the global threshold but failed a local check |
| Repeat a verification | Cache hits finished 20.54 seconds sooner at the median across five matched command groups |

These are results from one anonymized dataset. The token counts measure input size. Actual spending depends on what you send to a model and how it is billed. See [benchmark methods, limitations and a local example](docs/benchmarks.md).

Run `npm run benchmark` to measure false alarms and missed defects on five synthetic layouts. [See the labeled cases and scoring rules](docs/benchmarks.md#offline-accuracy-benchmark).

## Compare your own design

1. Set `FIGMA_ACCESS_TOKEN` in your environment using a [Figma personal access token](https://developers.figma.com/docs/rest-api/authentication/) with read access to the design. Keep it out of commands and source files.
2. Start your app and open it in the state shown by the design. Use stable content and make sure the fonts are available in Chromium.
3. Copy a Figma frame link that contains `node-id`. Replace the link, local URL and selector below. The selector must match one visible element.

```sh
node src/cli.ts verify "<frame-url>" --app "http://localhost:3000" --selector "#dashboard" --out .figcheck/check
```

To check a single component, add `--only "Toolbar"` and point `--selector` at the corresponding element. Figcheck keeps the enclosing frame's viewport and compares the selected area.

| If you need to… | Add |
| --- | --- |
| Catch a small change in an important component | `--regions "Toolbar,Checkout"` |
| Match specific layers to CSS selectors | `--layer-map .figcheck/layers.json` |
| Identify changing content while keeping it in the score | `--dynamic "Clock"` |
| Exclude a region from the pixel score | `--mask "Avatar"` |
| Check clipping and overflow at other widths | `--widths 390,768,1440` |
| Wait until the data is on the page | [`--wait-for ".alarm-row"`](docs/cli.md#waiting-for-data) |
| Inspect layout and styles without taking screenshots | `--no-visual` |
| Fail only on differences that an accepted report does not contain | [`--baseline .figcheck/accepted/report.json`](docs/cli.md#accepting-known-differences) |

The default pixel limit is 15% globally and in each 128 × 128 tile. Named regions use the same local limit. Set `--max-diff` and `--max-region-diff` independently to tune them. Use separate design frames for full visual checks at different breakpoints.

## Read the report

Start with the component recommendations. `FIX` points to a specific mismatch. `INSPECT` flags an uncertain match or an area to check visually. `REVIEW` identifies cases where the DOM measurements and local pixels tell different stories.

Figcheck can measure a transparent group from a single painted label. It reviews small arrow font differences against the screenshots, groups repeated grid perimeter failures and checks the coverage of signal graphics. [See the evidence requirements and limits](docs/cli.md#local-pixel-evidence).

Match confidence describes how sure Figcheck is that it found the right element. An exact match can still have the wrong color or size. For repeated elements, use `data-figma-id` or a [layer map](docs/cli.md#explicit-bindings) to make the relationship explicit.

```text
.figcheck/check/
├── verify-report.json       Latest status, run ID and artifact directory
└── runs/<run-id>/
    ├── contract.json        Expected layers, bounds, text and styles
    ├── verify-report.json   Findings, matches and recommendations
    ├── figma.png            Reference image
    ├── impl.png             Browser capture
    ├── diff.png             Changed pixels
    ├── compare.png          Side-by-side comparison
    └── regions.png          Failed areas and masks
```

For automation, use the exit code from `verify`. The demo wrapper handles the expected failure for you.

| Exit | Meaning |
| ---: | --- |
| `0` | The comparison completed without failures, or without new ones when you use `--baseline`. Warnings may remain. |
| `1` | The comparison completed and found differences. |
| `2` | The comparison could not complete. Check inputs, access and dependencies. |

## Other commands

```sh
node src/cli.ts outline "<section-url>" --depth 2
node src/cli.ts spec "<frame-url>" --only "Toolbar" --geometry --contract .figcheck/toolbar.json
node src/cli.ts diff "<base-frame-url>" "<target-frame-url>"
node src/cli.ts assets "<frame-url>" --icons-only --out .figcheck/icons
node src/cli.ts cache info
```

Use `spec` to get a compact layer tree for implementation work. Use `diff` to compare two Figma states, including individual rows in repeated layouts. The [CLI reference](docs/cli.md) covers version pinning, cached replays, layer matching and pixel thresholds.

## Keep design data private

Reports can contain design IDs, text and selectors. **Masks affect scoring only.** The original screenshots still contain the masked content. Store outputs under `.figcheck/` and review files before sharing them. An offline replay skips Figma requests, but the page you open can still load external resources. See [Handling private data](SECURITY.md).

## Contributing

Use a synthetic example in [bug reports](https://github.com/omercalik/figcheck/issues). Include the command, the expected result and the observed result. For a change to matching or comparison logic, add a regression test that demonstrates the difference.

```sh
npm run typecheck
npm test
```

The tests use local fixtures, mocked Figma responses and Chromium. No Figma token is required.

## License

[MIT](LICENSE) © 2026 omercalik
