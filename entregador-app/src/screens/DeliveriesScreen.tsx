import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, AppState, Linking, RefreshControl, ScrollView, Text, TextInput, TouchableOpacity, View } from "react-native";
import { ApiError, finishOrder, getMe, startRun, type Me, type Order } from "../api";
import { clearPairing, getToken } from "../storage";
import {
  currentPermissionMode,
  isTracking,
  requestLocationPermissions,
  requestNotificationPermission,
  startTracking,
  stopTracking,
  type TrackingMode,
} from "../tracking";
import { colors, s } from "../theme";
import ExplainScreen from "./ExplainScreen";

const brl = (cents: number) => (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const POLL_MS = 20000;

function address(o: Order) {
  return [o.street && `${o.street}, ${o.address_number ?? "s/n"}`, o.complement, o.zone_name].filter(Boolean).join(" - ");
}

function charge(o: Order) {
  if (o.payment_method === "dinheiro") {
    return o.change_for_cents ? `Cobrar ${brl(o.total_cents)} em dinheiro (troco para ${brl(o.change_for_cents)})` : `Cobrar ${brl(o.total_cents)} em dinheiro`;
  }
  return o.pix_paid ? "Já pago no Pix" : `Cobrar ${brl(o.total_cents)} (${o.payment_method})`;
}

async function openMaps(o: Order, app: "waze" | "maps") {
  const q = encodeURIComponent(address(o));
  const url = app === "waze" ? `waze://?q=${q}&navigate=yes` : `geo:0,0?q=${q}`;
  try {
    await Linking.openURL(url);
  } catch {
    await Linking.openURL(`https://www.google.com/maps/search/?api=1&query=${q}`);
  }
}

const digits = (p: string | null) => (p ?? "").replace(/\D/g, "");
const waNumber = (p: string | null) => (digits(p).length <= 11 ? `55${digits(p)}` : digits(p));

export default function DeliveriesScreen({ onUnpaired, onPrivacy }: { onUnpaired: () => void; onPrivacy: () => void }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<TrackingMode>("none");
  const [explain, setExplain] = useState(false);
  const [problemFor, setProblemFor] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [offlineError, setOfflineError] = useState<string | null>(null);
  const meRef = useRef<Me | null>(null);

  const refresh = useCallback(async () => {
    const token = await getToken();
    if (!token) return onUnpaired();
    setLoading(true);
    try {
      const data = await getMe(token);
      meRef.current = data;
      setMe(data);
      setOfflineError(null);
      const tracking = await isTracking();
      if (!data.run) {
        if (tracking) await stopTracking();
      } else if (data.run.status === "em_rota" && data.tracking && !tracking) {
        // App was restarted mid-run: resume without prompting.
        const m = await currentPermissionMode();
        if (m !== "none") {
          await startTracking(data.run.id, m);
          setMode(m);
        }
      } else if (data.run.status === "em_rota" && tracking) {
        setMode((await currentPermissionMode()) === "background" ? "background" : "foreground");
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        await stopTracking(false);
        await clearPairing();
        return onUnpaired();
      }
      setOfflineError(e instanceof Error ? e.message : "Erro ao atualizar.");
    } finally {
      setLoading(false);
    }
  }, [onUnpaired]);

  useEffect(() => {
    void refresh();
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (!timer) timer = setInterval(() => void refresh(), POLL_MS);
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    start();
    const sub = AppState.addEventListener("change", (st) => {
      if (st === "active") {
        void refresh();
        start();
      } else stop();
    });
    return () => {
      stop();
      sub.remove();
    };
  }, [refresh]);

  const fail = (e: unknown) => {
    Alert.alert("Ops", e instanceof Error ? e.message : "Algo deu errado.");
    // Stale screen (409): reload the run; the pairing stays.
    if (e instanceof ApiError && e.status === 409) void refresh();
  };

  async function begin() {
    const run = meRef.current?.run;
    const token = await getToken();
    if (!run || !token) return;
    setBusy(true);
    try {
      let m: TrackingMode = "none";
      if (meRef.current?.tracking) {
        m = await requestLocationPermissions();
        if (m === "none") {
          Alert.alert("Sem localização", "A saída vai começar sem enviar sua posição ao restaurante.");
        } else if (m === "foreground") {
          Alert.alert(
            "Só com o app aberto",
            "Sem a permissão \"o tempo todo\", a posição só é enviada com o app aberto na tela. Mantenha o app aberto durante a entrega.",
          );
        }
      }
      if (m !== "none" && !(await requestNotificationPermission())) {
        Alert.alert(
          "Notificação desativada",
          "A notificação fixa de entrega em andamento pode não aparecer. O envio da posição continua normalmente.",
        );
      }
      await startRun(token, run.id);
      if (m !== "none") await startTracking(run.id, m);
      setMode(m);
      await refresh();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  async function onSai() {
    if (!meRef.current?.tracking) return begin(); // plan without tracking: never asks for location
    const m = await currentPermissionMode();
    if (m === "background") return begin();
    setExplain(true);
  }

  async function finish(orderId: string, result: "entregue" | "problema", why?: string) {
    const token = await getToken();
    if (!token) return;
    setBusy(true);
    try {
      await finishOrder(token, orderId, result, why);
      setProblemFor(null);
      setReason("");
      await refresh();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  if (explain) {
    return (
      <ExplainScreen
        onCancel={() => setExplain(false)}
        onContinue={() => {
          setExplain(false);
          void begin();
        }}
      />
    );
  }

  const run = me?.run ?? null;
  const out = run?.status === "em_rota";

  return (
    <ScrollView
      style={s.screen}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void refresh()} />}
      keyboardShouldPersistTaps="handled"
    >
      <Text style={s.h1}>Minhas entregas</Text>
      {me && (
        <Text style={s.muted}>
          {me.courier.name} · {me.restaurant.name}
        </Text>
      )}
      {offlineError && <Text style={s.error}>{offlineError}</Text>}
      {out && me?.tracking && mode === "foreground" && (
        <View style={s.notice}>
          <Text style={s.noticeText}>
            Sem a permissão &quot;o tempo todo&quot;: a posição só é enviada com o app aberto. Mantenha esta tela aberta.
          </Text>
        </View>
      )}
      {out && me?.tracking && mode === "none" && (
        <View style={s.notice}>
          <Text style={s.noticeText}>Sua posição não está sendo enviada ao restaurante (localização não permitida).</Text>
        </View>
      )}
      {me && !run && <Text style={s.p}>Nenhuma entrega por enquanto. Quando o restaurante despachar, aparece aqui.</Text>}
      {run && !out && (
        <TouchableOpacity style={[s.btn, busy && { opacity: 0.6 }]} disabled={busy} onPress={onSai}>
          <Text style={s.btnText}>Saí</Text>
        </TouchableOpacity>
      )}
      {run?.orders.map((o) => (
        <View key={o.id} style={s.card}>
          <Text style={[s.p, { fontWeight: "700", marginBottom: 4 }]}>
            Pedido #{o.number} · {o.customer_name ?? "Cliente"}
          </Text>
          <Text style={s.p}>{address(o) || "Endereço não informado"}</Text>
          {o.reference ? <Text style={s.muted}>Referência: {o.reference}</Text> : null}
          <Text style={[s.p, { color: colors.brand, fontWeight: "600" }]}>{charge(o)}</Text>
          {o.delivery_issue ? <Text style={s.error}>Problema informado: {o.delivery_issue}</Text> : null}
          <View style={s.row}>
            <TouchableOpacity style={[s.btnGhost, s.grow]} onPress={() => void openMaps(o, "waze")}>
              <Text style={s.btnGhostText}>Waze</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[s.btnGhost, s.grow]} onPress={() => void openMaps(o, "maps")}>
              <Text style={s.btnGhostText}>Maps</Text>
            </TouchableOpacity>
          </View>
          {o.customer_phone ? (
            <View style={s.row}>
              <TouchableOpacity style={[s.btnGhost, s.grow]} onPress={() => void Linking.openURL(`tel:${digits(o.customer_phone)}`)}>
                <Text style={s.btnGhostText}>Ligar</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[s.btnGhost, s.grow]}
                onPress={() => void Linking.openURL(`https://wa.me/${waNumber(o.customer_phone)}`)}
              >
                <Text style={s.btnGhostText}>WhatsApp</Text>
              </TouchableOpacity>
            </View>
          ) : null}
          {out && o.status === "saiu_para_entrega" && (
            <>
              <TouchableOpacity style={[s.btn, busy && { opacity: 0.6 }]} disabled={busy} onPress={() => void finish(o.id, "entregue")}>
                <Text style={s.btnText}>Entreguei</Text>
              </TouchableOpacity>
              {problemFor === o.id ? (
                <>
                  <TextInput
                    style={[s.input, { fontSize: 16, letterSpacing: 0, textAlign: "left", paddingHorizontal: 12, marginTop: 8 }]}
                    value={reason}
                    onChangeText={setReason}
                    maxLength={200}
                    placeholder="Qual foi o problema? (mín. 3 letras)"
                    accessibilityLabel="Motivo do problema"
                  />
                  <TouchableOpacity
                    style={[s.btn, (busy || reason.trim().length < 3) && { opacity: 0.6 }]}
                    disabled={busy || reason.trim().length < 3}
                    onPress={() => void finish(o.id, "problema", reason.trim())}
                  >
                    <Text style={s.btnText}>Enviar problema</Text>
                  </TouchableOpacity>
                </>
              ) : (
                <TouchableOpacity style={s.btnGhost} onPress={() => setProblemFor(o.id)}>
                  <Text style={s.btnGhostText}>Tive um problema</Text>
                </TouchableOpacity>
              )}
            </>
          )}
        </View>
      ))}
      <TouchableOpacity style={s.btnGhost} onPress={onPrivacy}>
        <Text style={s.btnGhostText}>Privacidade</Text>
      </TouchableOpacity>
      {!run && (
        <TouchableOpacity
          style={s.btnGhost}
          onPress={() =>
            Alert.alert("Desparear", "Este celular deixará de receber entregas deste restaurante.", [
              { text: "Cancelar", style: "cancel" },
              { text: "Desparear", style: "destructive", onPress: () => void clearPairing() },
            ])
          }
        >
          <Text style={s.btnGhostText}>Desparear este celular</Text>
        </TouchableOpacity>
      )}
      <View style={{ height: 40 }} />
    </ScrollView>
  );
}
