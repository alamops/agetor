#!/bin/bash
# Checks that an app was signed for what it needs (docs/architecture/companion-ios.md, "Releasing"). Without its keychain groups it can't
# keep a key, and without `aps-environment` no notification reaches it.
#
#   apps/ios/scripts/check-entitlements.sh <path of the app> <team>
set -euo pipefail

app=$1 team=$2
fail() { echo "::error::$1"; exit 1; }
entitlement() { codesign -d --entitlements - --xml "$1" 2>/dev/null | plutil -extract "$2" xml1 -o - - || true; }
has() { [[ "$(entitlement "$1" "$2")" == *"<string>$3</string>"* ]] || fail "$(basename "$1") is not signed for $3, but: $(codesign -d --entitlements - "$1" 2>&1)"; }

push="$team.dev.agetor.companion.push"
service="$app/PlugIns/NotificationService.appex"
own="$team.$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Info.plist")"
has "$app" keychain-access-groups "$own"
has "$app" keychain-access-groups "$push"
has "$app" aps-environment production
has "$service" keychain-access-groups "$push"
# It may open pushes and nothing else.
if [[ "$(entitlement "$service" keychain-access-groups)" == *"<string>$own</string>"* ]]; then fail "The extension can read the app's keys"; fi
# The names by which the code asks for them.
[ "$(/usr/libexec/PlistBuddy -c 'Print :AgetorKeychainGroup' "$app/Info.plist")" = "$own" ] || fail "The app asks for another keychain group"
[ "$(/usr/libexec/PlistBuddy -c 'Print :AgetorPushKeychainGroup' "$app/Info.plist")" = "$push" ] || fail "The app asks for another push group"
[ "$(/usr/libexec/PlistBuddy -c 'Print :AgetorPushKeychainGroup' "$service/Info.plist")" = "$push" ] || fail "The extension asks for another push group"
