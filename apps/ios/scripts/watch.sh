#!/bin/bash
# Tells a slow machine from an app that hangs, while UI tests run (docs/architecture/companion-ios.md, "Checks").
#
#   nohup apps/ios/scripts/watch.sh > <file> 2>&1 &
#
# Once a minute: the load and what uses the most of the machine. When the app keeps a core busy for 20 seconds: what its main thread does.
set -uo pipefail

samples=0 busy=0 round=0
while sleep 5; do
  # `ps` gives an average that decays, so it takes a while to go up as well as down.
  read -r pid cpu < <(ps -Ao pid=,%cpu=,comm= 2> /dev/null | awk '/AgetorCompanion\.app\/AgetorCompanion$/ { print $1, int($2); exit }') || { busy=0; pid= cpu=0; }
  if [ $((round++ % 12)) -eq 0 ]; then
    echo "$(date -u +%H:%M:%S) load $(sysctl -n vm.loadavg) app ${cpu:-0}%"
    ps -Aro %cpu=,comm= 2> /dev/null | head -4 | awk '{ n = split($0, path, "/"); print "    " $1 "% " path[n] }'
  fi
  if [ "${cpu:-0}" -gt 80 ]; then busy=$((busy + 1)); else busy=0; fi
  if [ "$busy" -ge 4 ] && [ "$samples" -lt 5 ]; then
    samples=$((samples + 1)) busy=0
    echo "$(date -u +%H:%M:%S) THE APP IS BUSY: $cpu%"
    # Another process is only shown to root.
    sudo -n sample "$pid" 2 -mayDie 2> /dev/null | sed -n '/^Call graph/,/^Total number/p' | cut -c 1-240 | head -150
  fi
done
