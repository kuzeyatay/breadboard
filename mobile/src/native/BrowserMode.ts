import { Platform } from "react-native";
import { isRunningInExpoGo } from "expo";
import Constants, { ExecutionEnvironment } from "expo-constants";

// A static Expo Go launch can report an execution environment other than
// StoreClient. The Expo Go module and our preview manifest also identify it.
// Only the installed Android binary has our per-site media permission dialog.
export const externalBrowser=Platform.OS==="android" && (
  isRunningInExpoGo() || Constants.expoConfig?.extra?.breadboardPreview===true ||
  Constants.executionEnvironment===ExecutionEnvironment.StoreClient
);
