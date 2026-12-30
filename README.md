# Breadboard for iPhone

This branch contains the mobile client and an Xcode device build. The app connects to your own signed-in Breadboard desktop over a one-time QR. Your computer hosts your Gardens, files and chats. Keep it online while using the phone.

The GitHub Actions artifact contains an unsigned arm64 device IPA. Sign it locally for your own device. To build on macOS with Xcode 26, CocoaPods and Node 24, run:

```sh
cd mobile
npm ci --include=dev
bash scripts/ios-personal.sh
```

Choose **Settings → Connections → Mobile access** on the computer. Choose **Same Wi-Fi** or **Internet relay**, then **Breadboard app** and **Show pairing code**. Open the app and scan it. Only give control to a device you trust. The personal build excludes the APNs entitlement.

This client adapts [T3 Code Mobile](https://github.com/pingdotgg/t3code/tree/2bcb86d7615e122c5b0497778c1554b3d26308f3/apps/mobile). See [the upstream license](mobile/LICENSE.t3code) and the font notices in mobile/assets/fonts.
