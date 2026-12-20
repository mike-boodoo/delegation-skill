#!/bin/sh
# Copies the app's shared modules into the extension (extensions can't load code from a website),
# then builds the zip the site offers for download. Run after changing any of these app files.
set -e
cd "$(dirname "$0")"
for f in agent.js intent.js spec.js catalog.js metrics.js arbitrary.js actions.js sites.js; do
  { echo "// Copied from app/js/$f by extension/sync-shared.sh; edit the original."; cat "../app/js/$f"; } > "shared/$f"
done
rm -f ../app/extension/delegation-skill-extension.zip
mkdir -p ../app/extension
zip -qr ../app/extension/delegation-skill-extension.zip . -x 'sync-shared.sh' -x '*.DS_Store' -x 'test/*'
echo "Built app/extension/delegation-skill-extension.zip"
