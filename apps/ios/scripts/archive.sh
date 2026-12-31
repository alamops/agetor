#!/bin/bash
# Archives the app for a device and checks what came out (docs/architecture/companion-ios.md, "Releasing").
#
#   apps/ios/scripts/archive.sh <configuration> <team> <version> <build> <folder>
#
# It signs without a certificate and needs no account: the export signs for the App Store. The archive must be signed at all because the
# export takes the entitlements from it.
set -euo pipefail

configuration=$1 team=$2 version=$3 build=$4 folder=$5
cd "$(dirname "$0")/.."
fail() { echo "::error::$1"; exit 1; }

xcodebuild archive -project AgetorCompanion.xcodeproj -scheme AgetorCompanion -configuration "$configuration" \
  -destination 'generic/platform=iOS' -onlyUsePackageVersionsFromResolvedFile -derivedDataPath "$folder/derived" -archivePath "$folder/AgetorCompanion.xcarchive" \
  CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY=- AD_HOC_CODE_SIGNING_ALLOWED=YES PROVISIONING_PROFILE_REQUIRED=NO \
  DEVELOPMENT_TEAM="$team" MARKETING_VERSION="$version" CURRENT_PROJECT_VERSION="$build" -quiet

app="$folder/AgetorCompanion.xcarchive/Products/Applications/AgetorCompanion.app"
service="$app/PlugIns/NotificationService.appex"
for file in "$app/AgetorCompanion" "$app/Info.plist" "$service/NotificationService" "$service/Info.plist"; do
  [ -f "$file" ] || fail "The archive has no $file"
done

# Swift keeps text of up to 15 bytes out of the list that `strings` reads. Both of these are longer.
seam='ws://127.0.0.1:1'
grep -q "\"$seam\"" App/Seam.swift || fail "Seam.swift has no $seam any more, so this check looks for the wrong thing"
strings - "$app/AgetorCompanion" > "$folder/strings.txt"
grep -q 'https://www.agetor.dev/.well-known/' "$folder/strings.txt" || fail "The text of the build can't be read"
if grep -q "$seam" "$folder/strings.txt"; then fail "The build has the test seams"; fi

value() { /usr/libexec/PlistBuddy -c "Print :$2" "$1/Info.plist"; }
if value "$app" NSAppTransportSecurity 2>/dev/null; then fail "The build may use plain HTTP"; fi
[ "$(value "$app" CFBundleShortVersionString)" = "$version" ] || fail "The build has another version"
# Without it App Store Connect asks about encryption for every build.
[ "$(value "$app" ITSAppUsesNonExemptEncryption)" = false ] || fail "The build doesn't say that it uses only encryption that is exempt"

./scripts/check-entitlements.sh "$app" "$team"
