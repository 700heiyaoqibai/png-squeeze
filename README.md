# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/700heiyaoqibai/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/700heiyaoqibai/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor: it decodes each screenshot to RGBA, then screens every lossless form of
the image — a palette (colour type 3) when the image holds at most 256 colours, its entries ordered by
count, by luminance, or by a greedy similarity walk with the transparent entries first so tRNS stays a
short prefix; grey, grey+alpha, RGB or RGBA (types 0/4/2/6), with a tRNS key instead of an alpha
channel when every non-opaque pixel is one exact transparent value — under fixed row filters, the
minimum-sum and fewest-pairs heuristics, and a per-row brute force that weighs each filter by
deflating the row after the 32 KiB before it. Candidates are weighed with zlib at level 6, the best
few are deflated for real at level 9 under several memLevel/strategy settings, and the smallest
finished PNG wins. The work is a fixed screen — no clock, no randomness — so two runs of the program
produce byte-identical output. On the kit's practice set it scores 705,542 (the house fixed-paeth
baseline scores 420,399), every output pixel-exact and smaller than the scale compressor's PNG.

## Run it

```sh
node main.ts
```

main.ts reads each screenshot from /input/<id>/image.png and writes /output/<id>/image.png; outside a
container, MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR stand in for /input and /output.

---

<sub>Entered on [make.fun](https://make.fun/?ref=nfm04zqy&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
