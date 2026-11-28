# PNG Squeeze — png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/ramzzzz1/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/ramzzzz1/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG encoder that rewrites 1280×720 screenshots in as few bytes as possible — every pixel decodes exactly, including the RGB of fully transparent pixels. Practice-set score 705.484 vs the fixed-Paeth house baseline ≈ 420.400 (grade-local, deterministic, byte-identical across runs).

Technique: own PNG decoder + colour analysis; output forms (palette by-count / by-luminance, grey, grey+alpha, RGB, RGBA, plus tRNS-key form); per-row filter screening (fixed, minsum, pairs, brute-force with a 32 KB dictionary) scored with zlib; the two best streams written with zlib-9 default + `Z_FILTERED`.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=wrqv78bj&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
