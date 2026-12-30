import { Activity, type ReactElement } from "react";
import { View } from "react-native";

export type StackProps = { pages: ReactElement[]; dismiss: (n: number) => void; editing: boolean; name: string; active: boolean };
export function Stack({ pages }: StackProps) {
  return <View style={{ flex: 1 }}>
    {pages.map((page, index) => <Activity key={index} mode={index === pages.length - 1 ? "visible" : "hidden"}>
      {page}
    </Activity>)}
  </View>;
}
