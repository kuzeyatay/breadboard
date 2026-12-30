import { useFonts } from "expo-font";
import Constants from "expo-constants";
import { bodyFont, headingFont, mono, semibold } from "./theme";

// A release export loaded inside Expo Go has no embedded asset catalogue.
// Resolve its fonts explicitly over the same authenticated HTTPS connection.
// A standalone installation always reads the fonts from its own bundle.
const host = Constants.expoConfig?.hostUri;
const preview = Constants.expoConfig?.extra?.breadboardPreview === true && host &&
  /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*\.ts\.net:(?:8443|9443)$/.test(host);
const faces = preview ? {
  [bodyFont]: "https://" + host + "/assets/assets/fonts/BBText.ttf",
  [semibold]: "https://" + host + "/assets/assets/fonts/BBSemibold.ttf",
  [headingFont]: "https://" + host + "/assets/assets/fonts/BBHeading.ttf",
  [mono]: "https://" + host + "/assets/assets/fonts/BBMono.ttf",
} : {
  [bodyFont]: require("../../assets/fonts/BBText.ttf"),
  [semibold]: require("../../assets/fonts/BBSemibold.ttf"),
  [headingFont]: require("../../assets/fonts/BBHeading.ttf"),
  [mono]: require("../../assets/fonts/BBMono.ttf"),
};

export function useBreadboardFonts() {
  const [ready, error] = useFonts(faces);
  return ready || !!error;
}
