# Figcheck benchmarks

[Overview](../README.md) · [CLI reference](cli.md) · [Data handling](../SECURITY.md)

We measured the token count of a design spec, the local differences a page-wide score would miss and the duration of repeat checks.

The public results contain aggregate counts from one private design file and local test runs. The design links, identifiers, labels, commands, page addresses, screenshots and individual timings stay private. The [README demo](../examples/demo.ts) uses invented data.

## Offline accuracy benchmark

After the [local setup](../README.md#try-it-locally), run `npm run benchmark`. This command needs Chromium but no Figma account, application server or private design. It creates a fresh directory under `.figcheck/accuracy/` and prints its path. Keep the reports local. It never reads or writes an accepted baseline.

The [labeled cases](../examples/accuracy.ts) define expected layers and deliberate changes separately from the verifier. A browser renders a local reference for each layout, then the normal verification path captures each implementation in Chromium with the default pixel thresholds. No live design export or human review is implied.

| Layout | Clean controls | Deliberate defects |
| --- | ---: | --- |
| Inbox | 1 | Incorrect badge padding, fill, radius or position |
| Menu | 1 | Wrong arrow color, direction or position |
| Calendar | 1 | Missing frame, broken internal divider on the frameless grid |
| Traffic chart | 1 | Offscreen trace, short fragment |
| Shelf | 1 | Narrow, displaced or missing item |

Each case contributes once to `summary.json`. For the 5 clean cases, any FAIL is a false positive (FP), otherwise the case is a true negative (TN). For the 14 changed cases, a true positive (TP) requires a failure for the intended defect. An unrelated failure does not prevent a false negative (FN). The report gives recall (TP divided by 14) and the false positive rate (FP divided by 5). `flaggedDefects` counts changed screens with any failure, including failures unrelated to the intended defect. For example, an existing frame failure cannot identify a newly broken divider. It also records failure counts and checks diagnostic evidence for grouping, fallback fonts, nested labels and signal coverage. A mismatch or missing evidence sets a nonzero exit status. A runtime error stops the command.

These are synthetic regression controls. They are independent of the private design used below, but they exercise known failure modes. They do not estimate accuracy across arbitrary products. Review the per-case JSON and images before drawing conclusions from the totals.

### Local comparison

The same 19 cases ran on Windows with Node.js 24.17.0, Playwright Core 1.58.2 and Chromium. We ran the same benchmark script against the source at [25225b5](https://github.com/omercalik/figcheck/commit/25225b578c7a7802693c61debae4c45742bf9cbb) and the verifier with the four checks above. For each case, the reference, implementation and pixel diff PNGs were byte-for-byte identical across runs.

| Measure | 25225b5 | With the new checks |
| --- | ---: | ---: |
| Clean screens with a false alarm | 2 of 5 | 0 of 5 |
| Changed screens with any failure | 12 of 14 | 14 of 14 |
| Changed screens with the intended failure | 8 of 14 | 14 of 14 |

The two clean screens that previously failed contained a nested badge and an arrow rendered in a fallback font. The earlier verifier raised unrelated failures for three badge style changes and a broken divider. It did not flag the two incomplete traces. The new verifier identified all six intended failures. A correct diagnosis can still appear alongside other findings. These counts do not measure the fraction of individual findings that are correct.

## Design context

We counted 13 distinct selections, including five frames and eight regions inside frames. Each comparison used the same version and the same root node for both representations. For a selected region, the baseline contains only that region's subtree.

| Representation | UTF-8 bytes | Tokens | Fewer tokens than JSON | Reduction |
| --- | ---: | ---: | ---: | ---: |
| Minified node JSON | 9,328,939 | 2,759,417 | — | — |
| `spec --geometry` | 397,944 | 182,955 | 2,576,462 | 93.37% |
| `spec` | 172,479 | 62,286 | 2,697,131 | 97.74% |

The median reduction per selection was **97.73%** for `spec`. Individual reductions ranged from 96.71% to 98.85%. Disabling shared navigation and footer shortcuts produced the same compact output sizes on this sample.

**Where the reduction comes from.** The [extractor](../src/ir.ts) keeps layout, typography, paint and content useful to someone implementing a UI. It can abbreviate repeated structures and reuse style tokens. Geometry mode retains wrappers and prints IDs and bounds. Neither mode preserves every Figma property or vector path.

**How we counted.** We used `JSON.stringify` on the selected node without indentation or an API response envelope. We compared that string with each [spec renderer](../src/cli.ts) output, including its token header. We counted each string independently with [tiktoken](https://github.com/openai/tiktoken) 0.12.0, `o200k_base` and `encode_ordinary`. The table uses the ratio of summed counts. Each selection has equal weight in the median.

These numbers describe one pass over the text. They exclude chat instructions, image inputs, model responses and any separate JSON contracts. The CLI's four-characters-per-token estimate was not used. A reduction of 2.70 million input tokens applies only if the alternative is sending all 13 raw subtrees once. We did not measure model bills, answer quality or developer hours.

## Local visual checks

We replayed 13 pairs of equal-size reference and implementation screenshots. Each check used a 15% difference limit for the full image and each 128 × 128 pixel tile, including clipped edge tiles. No masks or named regions were applied.

| Decision | Comparisons |
| --- | ---: |
| Failed the full-image threshold | 2 |
| Passed the full-image threshold but failed at least one tile | 9 |
| Passed both thresholds | 2 |

**87 of 904 tiles** exceeded the limit. In nine comparisons, a reviewer relying on the global score alone would have missed a local difference. These are review signals. A different UI state or changing content can also cause a mismatch. The results do not establish a bug count or an accuracy rate.

### Fewer style findings on wrapped controls

A separate replay used the same captured DOM for both versions of the matcher. It preserved all 2,006 direct and combined label matches. In 11 cases, a transparent wrapper and a single nested control shared the same bounds. Reading the inner control's styles reduced the issue count for those cases from 49 to 12. Across all matches, the count changed from 2,879 to 2,842. Multiple issues can refer to one element.

## Repeat verification time

Of 53 completed historical `verify` runs, 14 belonged to five groups that had both a node-cache hit and a miss. We matched recorded arguments after excluding the output directory. Each group used a pinned design version and the same page, selector, viewport, wait time and thresholds within that group.

| Cache state | Runs | Median of group medians |
| --- | ---: | ---: |
| Miss | 5 | 29.44 s |
| Hit | 9 | 8.80 s |

For each group we subtracted its median hit duration from its median miss duration. All five differences favored the cached runs. The **median paired difference was 20.54 s**, and the median percentage reduction was **70.3%**. The median of the differences can differ from the difference of the two medians in the table.

The log records end-to-end command time and the node-cache state. The measurements include browser startup, page loading, waits and image work. Network latency and machine load were uncontrolled. These timings are historical observations and should not be used as a guaranteed speedup.

## Try the counting method

The private inputs are excluded. You can check the counting method with the small synthetic card from [the demo](../README.md#try-it-locally). Its results will differ from the table.

After running `npm run demo`, use a separate Python environment with `tiktoken==0.12.0`. Run this snippet from the repository root. The first tokenizer initialization may download its public encoding data. The text is counted locally.

```python
import json
import os
import subprocess
from pathlib import Path

import tiktoken

root = Path(".figcheck/demo")
entry = json.loads((root / "figcheck-v1/DemoDesignFile__1_1-full.json").read_bytes())
raw = json.dumps(entry["document"], ensure_ascii=False, separators=(",", ":"))
encoder = tiktoken.get_encoding("o200k_base")
baseline = len(encoder.encode_ordinary(raw))

for flags in ([], ["--geometry"]):
    output = subprocess.check_output(
        ["node", "src/cli.ts", "spec", "DemoDesignFile:1:1", "--offline", *flags],
        env={**os.environ, "FIGCHECK_CACHE_DIR": str(root), "FIGCHECK_NO_LOG": "1"},
    ).decode("utf-8").removesuffix("\n")
    tokens = len(encoder.encode_ordinary(output))
    print("spec", *flags, baseline, "->", tokens, f"({1 - tokens / baseline:.2%} fewer)")
```

When comparing your own inputs, keep the raw node and the spec in the same scope. Compare a selected component against its own JSON subtree. A whole-file baseline would overstate the benefit of a component-level extraction.
