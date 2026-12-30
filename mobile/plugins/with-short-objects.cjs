const { withAppBuildGradle } = require("expo/config-plugins");

// AGP passes a 1024 character object limit to CMake. The Ninja version in
// Google's Windows SDK 3.22.1 still rejects paths longer than 260 chars.
// Let CMake shorten generated React Native object directories instead.
module.exports = config => withAppBuildGradle(config, app => {
  const { modResults } = app;
  const anchor = "defaultConfig {";
  if (modResults.contents.includes("BREADBOARD_OBJECT_PATH")) return app;
  if (modResults.language !== "groovy" || !modResults.contents.includes(anchor)) {
    throw new Error("Unexpected Android project template.");
  }
  modResults.contents = modResults.contents.replace(anchor, anchor + `
        // BREADBOARD_OBJECT_PATH
        if (System.getProperty("os.name").startsWith("Windows")) {
            externalNativeBuild {
                cmake { arguments "-DCMAKE_OBJECT_PATH_MAX=240" }
            }
        }`);
  return app;
});
