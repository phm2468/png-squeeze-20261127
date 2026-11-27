# png-squeeze-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/phm2468/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/phm2468/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder: `main.ts` reads every screenshot under `/input` (1280x720 RGBA, stored uncompressed) and writes the same pixels to `/output` as the smallest PNG it can build. Every channel of every pixel decodes exactly as it was, a fully transparent pixel's colour too.

How it squeezes:

- The image is decoded once to RGBA, then every lossless form that can hold it is built: a palette (colour type 3, in count, luminance and first-use entry orders) when the image has at most 256 colours, grey (0), grey+alpha (4), RGB (2) or RGBA (6), with a tRNS key when the only transparency is one exact value no opaque pixel uses.
- Each form's rows are filtered in one shared screening pass: the five fixed filters and three per-row heuristics (minimum-sum, entropy, distinct byte pairs) all read the same five filtered variants of each row.
- The screened datasets are pooled across forms and ranked by a level-6 deflate with chunk overhead counted in; the best four, plus every form's unfiltered dataset, are deflated at zlib level 9, and the winner's data is retried under zlib's other strategies.
- Every choice is a function of the pixels alone -- no clock, no randomness -- so two runs write byte-identical answers, well inside the set's 60-second wall.

On the kit's practice set it scores 702,481 of 1,000,000, against the house baseline fixed-paeth 1.0.0's 420,399 on the same set: the eight screenshots, 3,687,468 stored bytes each, come back at 12,496 / 51,852 / 106,527 / 109,665 / 16,552 / 178,606 / 60,890 / 24,897 bytes, each one pixel-exact.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=zpha5r25&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
