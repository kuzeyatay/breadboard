#!/bin/bash
# Device build, ready to sign locally. The Mac never needs an Apple identity.
set -euo pipefail
trap 'echo "iPhone build failed at line $LINENO" >&2' ERR
cd "$(dirname "$0")/.."
export CI=1 BREADBOARD_PERSONAL_IOS=1 EXPO_NO_DOTENV=1 EXPO_NO_TELEMETRY=1
export COCOAPODS_DISABLE_STATS=1 LANG=en_US.UTF-8
if [[ "$(uname)" != Darwin ]]; then
  echo "Run on macOS with Xcode 26 or newer." >&2
  exit 1
fi
xcodebuild -version
sdk="$(xcrun --sdk iphoneos --show-sdk-version)"
if [[ "${sdk%%.*}" -lt 26 ]]; then
  echo "Select an Xcode installation with an iOS 26 or newer SDK." >&2
  exit 1
fi
if [[ ! -x node_modules/.bin/expo ]]; then npm ci --include=dev --no-fund --no-audit; fi
node scripts/bundle-reader.mjs
node node_modules/expo/bin/cli prebuild --platform ios --no-install
if find ios ! -path '*/Pods/*' -name '*.entitlements' -exec grep -lE 'aps-environment|com.apple.developer.icloud' {} + | grep .; then
  echo "A paid-only entitlement was requested." >&2
  exit 1
fi
pod install --project-directory=ios
grep -q "BreadboardControls" ios/Podfile.lock || { echo "Missing native controls pod." >&2; exit 1; }
build_dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/breadboard-iphone.XXXXXX")"
workspace="$(find ios -maxdepth 1 -name '*.xcworkspace' -print -quit)"
if [[ -z "$workspace" ]]; then echo "Missing iOS workspace." >&2; exit 1; fi
scheme="$(basename "$workspace" .xcworkspace)"
echo "Building $scheme for a physical iPhone"
mkdir -p dist
export NODE_BINARY="$(command -v node)" NODE_ENV=production
# Avoid ad-hoc signing and use the local installer's full app signing step.
if ! xcodebuild -workspace "$workspace" -scheme "$scheme" -configuration Release \
    -destination 'generic/platform=iOS' -sdk iphoneos -derivedDataPath "$build_dir/Xcode" \
    -jobs 4 -quiet CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
    COMPILER_INDEX_STORE_ENABLE=NO DEVELOPMENT_TEAM="" ONLY_ACTIVE_ARCH=NO build \
    > "$build_dir/xcode.log" 2>&1; then
  grep -iE 'error:|fatal error|failed with|Command .* failed|No such file|not found|nonzero exit' "$build_dir/xcode.log" | tail -n 75 || true
  tail -n 55 "$build_dir/xcode.log"
  exit 1
fi
app="$build_dir/Xcode/Build/Products/Release-iphoneos/$scheme.app"
info="$app/Info.plist"
test -f "$info"
executable="$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$info")"
test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$info")" = "com.kuzeyatay.breadboard.mobile"
test "$(/usr/libexec/PlistBuddy -c 'Print DTPlatformName' "$info")" = "iphoneos"
test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleURLTypes:0:CFBundleURLSchemes:0' "$info")" = "breadboard-mobile" || \
  /usr/libexec/PlistBuddy -c 'Print CFBundleURLTypes' "$info" | grep -F 'breadboard-mobile'
test -s "$app/main.jsbundle"
test -s "$app/Assets.car"
test ! -e "$app/embedded.mobileprovision"
# -verify_arch treats all following arguments as CPU names. The platform
# was checked above against the bundle metadata produced by Xcode.
xcrun lipo "$app/$executable" -verify_arch arm64
xcrun vtool -show-build "$app/$executable"
mkdir -p "$build_dir/Payload"
ditto "$app" "$build_dir/Payload/$scheme.app"
cp LICENSE.t3code "$build_dir/Payload/$scheme.app/T3-LICENSE.txt"
cp assets/fonts/*-OFL.txt "$build_dir/Payload/$scheme.app/"
ipa="Breadboard-iPhone.ipa"
(cd "$build_dir" && /usr/bin/zip -qry "$ipa" Payload)
unzip -tq "$build_dir/$ipa"
cp "$build_dir/$ipa" "dist/$ipa"
(cd dist && shasum -a 256 "$ipa" | tee "$ipa.sha256")
echo "Built dist/$ipa for local personal signing."
