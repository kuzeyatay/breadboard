import type { ReactNode } from "react";
import type { Tab } from "../../../types";
export const tabs: Tab[] = ["Home", "Explorer", "Spaces", "Terminal", "Settings"];
export type WorkspaceProps = {
  selected: Tab;
  select: (tab: Tab) => void;
  hidden: boolean;
  children: (tab: Tab) => ReactNode;
};
