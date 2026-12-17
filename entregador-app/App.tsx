import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { getToken, onRevoked } from "./src/storage";
import PairScreen from "./src/screens/PairScreen";
import DeliveriesScreen from "./src/screens/DeliveriesScreen";
import PrivacyScreen from "./src/screens/PrivacyScreen";
import { s } from "./src/theme";

type Route = "loading" | "pair" | "deliveries" | "privacy";

export default function App() {
  const [route, setRoute] = useState<Route>("loading");
  const [paired, setPaired] = useState(false);

  useEffect(() => {
    void getToken().then((t) => {
      setPaired(!!t);
      setRoute(t ? "deliveries" : "pair");
    });
    // Pairing revoked (401): drop to the pair screen.
    return onRevoked(() => {
      setPaired(false);
      setRoute("pair");
    });
  }, []);

  const unpaired = useCallback(() => {
    setPaired(false);
    setRoute("pair");
  }, []);

  return (
    <>
      <StatusBar style="dark" />
      {route === "loading" && (
        <View style={[s.screen, { justifyContent: "center" }]}>
          <ActivityIndicator />
        </View>
      )}
      {route === "pair" && (
        <PairScreen
          onPaired={() => {
            setPaired(true);
            setRoute("deliveries");
          }}
          onPrivacy={() => setRoute("privacy")}
        />
      )}
      {route === "deliveries" && <DeliveriesScreen onUnpaired={unpaired} onPrivacy={() => setRoute("privacy")} />}
      {route === "privacy" && <PrivacyScreen onBack={() => setRoute(paired ? "deliveries" : "pair")} />}
    </>
  );
}
