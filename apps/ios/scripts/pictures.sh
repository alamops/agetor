#!/bin/bash
# Takes the pictures out of the results of UI tests (docs/architecture/companion-ios.md, "Checks").
#
#   apps/ios/scripts/pictures.sh <folder> <longest side> <quality>
#
# Each <folder>/<name>.xcresult gives <folder>/pictures/<name>. They are printed too, small, for an agent whose network has no way to the
# artifacts.
set -euo pipefail

folder=$1 size=$2 quality=$3
for result in "$folder"/*.xcresult; do
  [ -d "$result" ] || continue
  xcrun xcresulttool export attachments --path "$result" --output-path "$folder/pictures/$(basename "$result" .xcresult)"
done
[ -d "$folder/pictures" ] || exit 0
find "$folder/pictures" -type f \( -name '*.png' -o -name '*.jpg' -o -name '*.jpeg' -o -name '*.heic' \) | sort | while read -r file; do
  sips -s format jpeg -s formatOptions "$quality" -Z "$size" "$file" --out "$folder/small.jpg" > /dev/null
  echo "PICTURE $(basename "$(dirname "$file")") $(basename "$file")"
  base64 -b 4000 -i "$folder/small.jpg"
  echo "END"
done
find "$folder/pictures" -name manifest.json -exec sh -c 'echo MANIFEST; plutil -convert json -o - "$1"; echo' _ {} \;
