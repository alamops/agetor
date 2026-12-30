#!/bin/bash
# Prints where an app or a test ended by itself: the reason, the thread that did it and the main thread (docs/architecture/companion-ios.md, "Checks").
#
#   apps/ios/scripts/crashes.sh <folder>
#
# After pictures.sh, which takes the reports out of the results.
set -uo pipefail

find "$1/pictures" -name '*.ips' | while read -r file; do
  echo "CRASH $(basename "$file")"
  tail -n +2 "$file" | jq -r '.usedImages as $images | .procName, .captureTime, (.exception, .termination, .asi | tojson),
    ([.lastExceptionBacktrace // empty], [.threads | to_entries[] | select(.key == 0 or .value.triggered) | .value.frames] | .[] | "--", (.[:60][] | "\($images[.imageIndex].name) \(.symbol) \(.sourceFile):\(.sourceLine)"))' | cut -c 1-240
done
