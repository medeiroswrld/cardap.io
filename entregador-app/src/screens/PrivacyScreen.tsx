import { ScrollView, Text, TouchableOpacity } from "react-native";
import { s } from "../theme";

export default function PrivacyScreen({ onBack }: { onBack: () => void }) {
  return (
    <ScrollView style={s.screen}>
      <Text style={s.h1}>Privacidade</Text>
      <Text style={s.p}>O que coletamos: a localização do celular (latitude, longitude e precisão).</Text>
      <Text style={s.p}>Quando: só entre o toque em &quot;Saí&quot; e o fim das entregas da saída. Fora disso, nada é coletado.</Text>
      <Text style={s.p}>
        Quem vê: a equipe do restaurante. O cliente vê a posição só durante a entrega dele, e nunca o trajeto.
      </Text>
      <Text style={s.p}>Por quanto tempo: 30 dias, depois os pontos são apagados.</Text>
      <Text style={s.p}>
        Se o restaurante revogar este celular, o acesso termina. Se o seu cadastro for excluído, seus dados pessoais são
        removidos.
      </Text>
      <TouchableOpacity style={s.btn} onPress={onBack}>
        <Text style={s.btnText}>Voltar</Text>
      </TouchableOpacity>
    </ScrollView>
  );
}
