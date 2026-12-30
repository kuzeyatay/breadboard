import { NavigationBar } from "expo-navigation-bar";
import { dark, useTheme } from "../lib/theme";

export function SystemButtons() {
  return <NavigationBar style={useTheme() === dark ? "light" : "dark"}/>;
}
