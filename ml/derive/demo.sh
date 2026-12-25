#!/bin/sh
# End to end on synthetic data: generate, train, compare with the unsupervised baseline and the repository's
# own local fallback. Needs Python 3.9+ with numpy and scikit-learn, and Node 18+.
set -e
cd "$(dirname "$0")/../.."
OUT="${1:-ml/derive/out}"
mkdir -p "$OUT"
python3 ml/derive/synth.py --sessions 800 --out "$OUT/synth.jsonl"
python3 ml/derive/train.py "$OUT/synth.jsonl" --out "$OUT/derive-weights.json"
node ml/derive/repo_baseline.mjs < "$OUT/synth.jsonl" > "$OUT/repo-local.jsonl"
python3 ml/derive/evaluate.py "$OUT/synth.jsonl" --weights "$OUT/derive-weights.json" --predictions "$OUT/repo-local.jsonl"
