import { registerRootComponent } from "expo";

// Imported for its side effect: defines the "fomeplay-location" task at module top level,
// so it is registered when the OS starts the app headless to deliver a location update.
import "./src/tracking";
import App from "./App";

registerRootComponent(App);
