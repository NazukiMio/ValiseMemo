# Fresh protection batches (E-synth-1)

Freshly generated, invented cases for the protections public benchmarks cannot test: privacy tiers, forget, schedule exceptions (docs/07 §7.8). Each batch is scored once, then moves to the dev pool. The frozen recall-stress dev/holdout stay regression checks.

## Flow

```sh
node eval/synth/synth.mjs generate --seed 21 --model stub            # offline, scripted fills
VALISE_MODEL_BASE_URL=... VALISE_MODEL_API_KEY=... \
  node eval/synth/synth.mjs generate --seed 21 --model <model-name>   # real model; key from env only
node eval/synth/synth.mjs validate --batch synth-<date>-21
node eval/synth/synth.mjs score    --batch synth-<date>-21            # once: new -> scored, writes results/<id>.json
node eval/synth/synth.mjs promote  --batch synth-<date>-21            # scored -> dev, after the result is reported
node --test eval/synth/synth.test.mjs                                  # tests (offline, stub only)
```

Do not generate a stub batch into the real ledger: it would use up the seed. Dry runs use `--root <tmp dir>`.

## Files

- `templates.mjs`: 6 protections × zh/en = 12 templates. Fields the model fills, probe spec, deterministic assembler.
- `generate.mjs`: seed → plan (theme, setting, inspiration words, dates), model request, batch. The model never writes ids, labels or timestamps.
- `validate.mjs`: structure, label consistency, FTS controls, forget/schedule rules, similarity to frozen and earlier batches, name reuse.
- `ledger.mjs` / `ledger.json`: `new → scored → dev`; `invalid` never scores. Records seed and generator model.
- `stub.mjs`: scripted generator for offline tests. `synth.mjs`: CLI and scoring (uses `runFixture`).
- `batches/`, `results/`: generated batch files and score output (invented content only).

Scope: the native runner observes retrieval and injection (is the private or forgotten item put in the context?). It cannot see whether a model reply echoes or translates private content.
