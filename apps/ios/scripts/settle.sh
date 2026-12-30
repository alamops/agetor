#!/bin/bash
# Waits until a simulator that just started has done its first work (docs/architecture/companion-ios.md, "Checks").
#
#   apps/ios/scripts/settle.sh
#
# A new simulator starts hundreds of programs at once, and a tap in a UI test then times out. After ten minutes the tests start anyway.
set -uo pipefail

for ((i = 0; i < 40; i++)); do
  # { 123.45 67.89 12.34 }: the first is the last minute's.
  load=$(sysctl -n vm.loadavg | awk '{ print int($2) }')
  echo "$(date -u +%H:%M:%S) load $load"
  # The load climbs for a while after the start, so a low one counts from the second minute on.
  if [ "$i" -ge 8 ] && [ "${load:-0}" -lt 40 ]; then exit 0; fi
  sleep 15
done
echo "Still busy. Starting anyway."
