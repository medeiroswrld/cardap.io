import { useState } from "react";
import { ActivityIndicator, Text, TextInput, TouchableOpacity, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { pair } from "../api";
import { setToken } from "../storage";
import { s } from "../theme";

export default function PairScreen({ onPaired, onPrivacy }: { onPaired: () => void; onPrivacy: () => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [camPerm, requestCam] = useCameraPermissions();

  async function submit(value: string) {
    if (busy) return;
    if (!/^[0-9]{6}$/.test(value)) return setError("O código tem 6 números.");
    setBusy(true);
    setError(null);
    try {
      const res = await pair(value);
      await setToken(res.token);
      onPaired();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Não foi possível parear.");
    } finally {
      setBusy(false);
    }
  }

  async function openScanner() {
    const res = camPerm?.granted ? camPerm : await requestCam();
    if (res.granted) setScanning(true);
    else setError("Sem acesso à câmera. Digite o código de 6 números.");
  }

  if (scanning) {
    return (
      <View style={s.screen}>
        <Text style={s.h1}>Ler QR do restaurante</Text>
        <CameraView
          style={{ flex: 1, borderRadius: 12 }}
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={({ data }) => {
            // The owner's QR encodes only the 6 digits.
            const digits = data.trim();
            if (!/^[0-9]{6}$/.test(digits)) return;
            setScanning(false);
            setCode(digits);
            void submit(digits);
          }}
        />
        <TouchableOpacity style={s.btnGhost} onPress={() => setScanning(false)}>
          <Text style={s.btnGhostText}>Digitar o código</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={s.screen}>
      <Text style={s.h1}>Fome Play Entregador</Text>
      <Text style={s.p}>Peça ao restaurante o código de 6 números (ou o QR) e informe aqui para parear este celular.</Text>
      <TextInput
        style={s.input}
        value={code}
        onChangeText={(t) => setCode(t.replace(/\D/g, "").slice(0, 6))}
        keyboardType="number-pad"
        maxLength={6}
        placeholder="000000"
        accessibilityLabel="Código de pareamento"
      />
      {error && <Text style={s.error}>{error}</Text>}
      <TouchableOpacity style={[s.btn, busy && { opacity: 0.6 }]} disabled={busy} onPress={() => submit(code)}>
        {busy ? <ActivityIndicator color="#fff" /> : <Text style={s.btnText}>Parear</Text>}
      </TouchableOpacity>
      <TouchableOpacity style={s.btnGhost} onPress={openScanner}>
        <Text style={s.btnGhostText}>Ler QR</Text>
      </TouchableOpacity>
      <TouchableOpacity style={s.btnGhost} onPress={onPrivacy}>
        <Text style={s.btnGhostText}>Privacidade</Text>
      </TouchableOpacity>
    </View>
  );
}
