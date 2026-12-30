const { withAndroidManifest, withProjectBuildGradle } = require("expo/config-plugins");

// Expo regenerates android/ on clean builds. Keep the library in node_modules
// untouched and apply the same source overlay to both client variants.
const hook = 'apply from: new File(rootDir, "../plugins/website-media.gradle")';
module.exports = config => {
  config = withAndroidManifest(config, project => {
    // A non-clean Expo prebuild keeps the previous tools:node="remove" rule.
    const permissions = project.modResults.manifest["uses-permission"] ??= [];
    const audio = permissions.find(entry => entry.$["android:name"] === "android.permission.RECORD_AUDIO");
    if (audio) delete audio.$["tools:node"];
    else permissions.push({ $: { "android:name": "android.permission.RECORD_AUDIO" } });
    // Android infers hardware requirements from CAMERA and RECORD_AUDIO.
    // Browsing and pairing by link also work on devices without these inputs.
    const features = project.modResults.manifest["uses-feature"] ??= [];
    for (const name of ["android.hardware.microphone", "android.hardware.camera", "android.hardware.camera.autofocus"]) {
      const feature = features.find(entry => entry.$["android:name"] === name);
      if (feature) feature.$["android:required"] = "false";
      else features.push({ $: { "android:name": name, "android:required": "false" } });
    }
    return project;
  });
  return withProjectBuildGradle(config, project => {
    const file = project.modResults;
    const anchor = 'apply plugin: "expo-root-project"';
    if (file.language !== "groovy" || !file.contents.includes(anchor)) throw new Error("Unexpected Android project for website permissions.");
    if (!file.contents.includes(hook)) file.contents = file.contents.replace(anchor, hook + "\n" + anchor);
    return project;
  });
};
