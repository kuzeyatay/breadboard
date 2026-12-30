#!/bin/bash
# Release-mode first launch on a new simulator, with no account or local server.
set -euo pipefail
cd "$(dirname "$0")/.."
export CI=1 BREADBOARD_PERSONAL_IOS=1 EXPO_NO_DOTENV=1 EXPO_NO_TELEMETRY=1
export COCOAPODS_DISABLE_STATS=1 LANG=en_US.UTF-8
if [[ "$(uname)" != Darwin ]]; then
  echo "Use macOS with Xcode 26 and an iOS 26 simulator." >&2
  exit 1
fi
xcodebuild -version
sim="$(xcrun simctl list devices available -j | node -e '
  let candidates=[];
  for (const [key, devices] of Object.entries(JSON.parse(require("node:fs").readFileSync(0,"utf8")).devices)) {
    const version=key.match(/\.iOS-(26)-(\d+)/);
    if (!version) continue;
    for (const device of devices) if (device.isAvailable && /^iPhone \d+/.test(device.name)) {
      candidates.push({...device, version:Number(version[2])});
    }
  }
  const selected=candidates.sort((a,b)=>b.version-a.version ||
    Number(b.name==="iPhone 17 Pro")-Number(a.name==="iPhone 17 Pro"))[0];
  if(!selected)throw Error("Missing iOS 26 runtime.");
  console.error(selected.name+" iOS 26."+selected.version);
  console.log(selected.udid);')"
build_dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/breadboard-sim.XXXXXX")"
# Keep compilation separate from simulator boot on the same runner. Running
# this script locally with no arguments still builds and tests in one go.
if [[ -n "${BREADBOARD_SIM_APP:-}" ]]; then
  app="$BREADBOARD_SIM_APP"
else
  if [[ ! -x node_modules/.bin/expo ]]; then npm ci --include=dev --no-fund --no-audit; fi
  node scripts/bundle-reader.mjs
  node node_modules/expo/bin/cli prebuild --platform ios --no-install
  pod install --project-directory=ios
  workspace="$(find ios -maxdepth 1 -name '*.xcworkspace' -print -quit)"
  scheme="$(basename "$workspace" .xcworkspace)"
  export NODE_BINARY="$(command -v node)" NODE_ENV=production
  if ! xcodebuild -workspace "$workspace" -scheme "$scheme" -configuration Release \
      -sdk iphonesimulator -destination "platform=iOS Simulator,id=$sim" \
      -derivedDataPath "$build_dir/Xcode" -jobs 2 -quiet ONLY_ACTIVE_ARCH=YES \
      CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO COMPILER_INDEX_STORE_ENABLE=NO DEBUG_INFORMATION_FORMAT=dwarf build \
      > "$build_dir/xcode.log" 2>&1; then
    grep -iE 'error:|fatal error|failed with|Command .* failed|No such file|not found|nonzero exit' "$build_dir/xcode.log" | tail -n 60 || true
    tail -n 35 "$build_dir/xcode.log"
    exit 1
  fi
  app="$build_dir/Xcode/Build/Products/Release-iphonesimulator/$scheme.app"
fi
test -s "$app/main.jsbundle"
bundle_id="$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app/Info.plist")"
test "$bundle_id" = "com.kuzeyatay.breadboard.mobile"
if [[ "${1:-}" == --build-only ]]; then
  printf 'app=%s\n' "$app" >> "${GITHUB_OUTPUT:?Missing job output}"
  exit 0
fi
mkdir -p dist/iphone-launch
cat > "$build_dir/recognize.swift" <<'SWIFT'
import Foundation
import Vision
let request = VNRecognizeTextRequest()
request.recognitionLanguages = ["en-US"]
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
request.usesCPUOnly = true
let url = URL(fileURLWithPath: CommandLine.arguments[1])
try VNImageRequestHandler(url: url, options: [:]).perform([request])
let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
  .joined(separator: " ").lowercased()
let expected = ["pair this device", "scan pairing code", "paste pairing link"]
let missing = expected.filter { !text.contains($0) }
if !missing.isEmpty {
  print("Waiting for first launch controls", missing)
  exit(1)
}
print("Verified native pairing title, scanner and paste action")
SWIFT
xcrun --sdk macosx swiftc "$build_dir/recognize.swift" -o "$build_dir/recognize"
xcrun simctl bootstatus "$sim" -b
trap 'xcrun simctl shutdown "$sim" >/dev/null 2>&1 || true' EXIT
xcrun simctl install "$sim" "$app"
xcrun simctl status_bar "$sim" override --time "9:41" --batteryState charged --batteryLevel 100 || true
for appearance in light dark; do
  xcrun simctl ui "$sim" appearance "$appearance"
  xcrun simctl launch --terminate-running-process "$sim" "$bundle_id"
  image="dist/iphone-launch/iphone-$appearance.png"
  ok=0
  for delay in 9 7 12 15; do
    sleep "$delay"
    xcrun simctl io "$sim" screenshot "$image"
    if "$build_dir/recognize" "$image"; then ok=1; break; fi
  done
  if [[ $ok != 1 ]]; then
    xcrun simctl spawn "$sim" log show --last 1m --style compact --predicate 'process == "Breadboard" AND (messageType == error OR messageType == fault)' | tail -n 35 || true
    exit 1
  fi
done
