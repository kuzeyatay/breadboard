// Based on the camera workflow in T3's ConnectionsNewRouteScreen.
import { CameraView, useCameraPermissions } from "expo-camera";
import { useRef } from "react";
import { View, Linking } from "react-native";
import { ScanLine } from "lucide-react-native";
import { Button, Label } from "../../components/ui/controls";

export function Scanner({ connect, close }: { connect: (link: string) => void; close: () => void }) {
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const scanned = useRef(false);
  return <View style={{ gap: 12 }}>
    {cameraPermission?.granted ?
      <View style={{ overflow: "hidden", borderRadius: 28, aspectRatio: 1 }}>
        <CameraView barcodeScannerSettings={{ barcodeTypes: ["qr"] }} facing="back" style={{ flex: 1 }}
          onBarcodeScanned={({ data }) => {
            if (scanned.current) return;
            scanned.current = true;
            close();
            connect(data);
          }} />
      </View> :
      <View style={{ gap: 12 }}>
        <Label tone="dim">Allow camera access to scan the code on your computer. You can also paste the link.</Label>
        <Button icon={ScanLine} title={cameraPermission?.canAskAgain === false ? "Open camera settings" : "Allow camera"}
          onPress={() => void (cameraPermission?.canAskAgain === false ? Linking.openSettings() : requestCameraPermission())} />
      </View>}
    <Button title="Cancel scan" kind="quiet" onPress={close} />
  </View>;
}
