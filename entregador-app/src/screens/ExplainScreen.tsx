import { ScrollView, Text, TouchableOpacity } from "react-native";
import { s } from "../theme";

/** Shown before the system asks for "Permitir o tempo todo". */
export default function ExplainScreen({ onContinue, onCancel }: { onContinue: () => void; onCancel: () => void }) {
  return (
    <ScrollView style={s.screen}>
      <Text style={s.h1}>Por que pedimos sua localização</Text>
      <Text style={s.p}>
        Quando você toca em &quot;Saí&quot;, o app envia a sua posição ao restaurante para ele acompanhar a entrega. O cliente vê
        a posição só durante a entrega dele.
      </Text>
      <Text style={s.p}>
        Para funcionar com a tela apagada ou com o Waze aberto, o Android vai pedir a permissão &quot;Permitir o tempo
        todo&quot;. Uma notificação fixa &quot;Fome Play: entrega em andamento&quot; aparece enquanto isso.
      </Text>
      <Text style={s.p}>O rastreio só acontece entre &quot;Saí&quot; e o fim das entregas, e para sozinho depois.</Text>
      <Text style={s.muted}>Se você negar, o app continua funcionando, mas só envia a posição com o app aberto na tela.</Text>
      <TouchableOpacity style={s.btn} onPress={onContinue}>
        <Text style={s.btnText}>Entendi, continuar</Text>
      </TouchableOpacity>
      <TouchableOpacity style={s.btnGhost} onPress={onCancel}>
        <Text style={s.btnGhostText}>Agora não</Text>
      </TouchableOpacity>
    </ScrollView>
  );
}
