#!/bin/bash
# Builds the small app the tests on real devices install:  build.sh android|ios <folder>
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$2" && cd "$2"

if [ "$1" = ios ]; then
  mkdir -p Shop.app
  xcrun --sdk iphonesimulator swiftc -parse-as-library -target arm64-apple-ios17.0-simulator "$here/Shop.swift" -o Shop.app/Shop
  cat > Shop.app/Info.plist <<'P'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.acme.shop</string>
  <key>CFBundleExecutable</key><string>Shop</string>
  <key>CFBundleName</key><string>Shop</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSRequiresIPhoneOS</key><true/>
  <key>MinimumOSVersion</key><string>17.0</string>
  <key>UIDeviceFamily</key><array><integer>1</integer><integer>2</integer></array>
  <key>UILaunchScreen</key><dict/>
</dict></plist>
P
  codesign --force --sign - Shop.app
  exit
fi

tools=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)
platform=$(ls -d "$ANDROID_HOME"/platforms/android-*/android.jar | sort -V | tail -1)
"$tools/aapt2" link -o shop.zip -I "$platform" --manifest "$here/AndroidManifest.xml"
javac -source 11 -target 11 -cp "$platform" -d classes "$here/Shop.java"
"$tools/d8" --lib "$platform" --min-api 26 --output . classes/com/acme/shop/*.class
zip -q shop.zip classes.dex
"$tools/zipalign" -f 4 shop.zip shop.apk
[ -f debug.keystore ] || keytool -genkeypair -keystore debug.keystore -storepass android -alias debug -keyalg RSA -validity 1000 -dname CN=Debug
"$tools/apksigner" sign --ks debug.keystore --ks-pass pass:android shop.apk
