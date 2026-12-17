"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { requestJson } from "@/lib/client-api";
import { parseMoneyInput } from "@/lib/coupons";
import { isValidPhone, normalizePhone, PHONE_MESSAGE } from "@/lib/phone";
import { money } from "@/lib/utils";
import { Button } from "../ui/button";

type CourierRow = {
  id: string;
  name: string;
  phone: string | null;
  fee_cents: number;
  active: boolean;
  created_at: string;
  last_seen_at: string | null;
};
type DeviceRow = {
  id: string;
  courier_id: string;
  platform: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};
type PairingCode = { courierId: string; code: string; expiresAt: number; qr: string };

// remove_courier keeps the row anonymised so old orders keep their history.
const REMOVED_NAME = "Entregador removido";

function feeInput(cents: number) {
  return (cents / 100).toFixed(2).replace(".", ",");
}

function countdown(ms: number) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function phoneText(raw: string) {
  const d = normalizePhone(raw);
  if (!isValidPhone(d)) return raw;
  return d.length === 11 ? `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}` : `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
}

function usedText(iso: string | null) {
  if (!iso) return "ainda não usado";
  return `usado em ${new Date(iso).toLocaleDateString("pt-BR")}`;
}

export function CouriersAdmin({ restaurantId }: { restaurantId: string }) {
  const base = `/api/restaurants/${restaurantId}/couriers`;
  const [couriers, setCouriers] = useState<CourierRow[] | null>(null);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [working, setWorking] = useState(false);
  const [editing, setEditing] = useState<CourierRow | "new" | null>(null);
  const [pairing, setPairing] = useState<PairingCode | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const data = await requestJson<{ couriers: CourierRow[]; devices: DeviceRow[] }>(base);
      if (mine !== latest.current) return;
      setCouriers(data.couriers.filter((c) => c.name !== REMOVED_NAME));
      setDevices(data.devices);
      setLoadError("");
    } catch (err) {
      if (mine === latest.current) setLoadError((err as Error).message);
    }
  }, [base]);
  useEffect(() => {
    queueMicrotask(() => void load());
  }, [load]);

  const expiresAt = pairing?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= expiresAt) setPairing(null);
    }, 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);

  async function act(work: () => Promise<void>, done?: string) {
    setWorking(true);
    setError("");
    setNote("");
    try {
      await work();
      if (done) setNote(done);
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setWorking(false);
    }
  }

  function saveCourier(form: FormData) {
    const name = String(form.get("name")).trim();
    const phoneRaw = String(form.get("phone")).trim();
    const fee = parseMoneyInput(String(form.get("fee")));
    if (name.length < 2 || name.length > 60) return setError("O nome deve ter de 2 a 60 letras.");
    const phone = phoneRaw ? normalizePhone(phoneRaw) : "";
    if (phone && !isValidPhone(phone)) return setError(PHONE_MESSAGE);
    if (fee === null || fee > 100000) return setError("Informe o valor por entrega entre R$ 0,00 e R$ 1.000,00. Use vírgula, ex.: 6,00");
    const id = editing && editing !== "new" ? editing.id : null;
    void act(async () => {
      await requestJson(base, { id, name, phone: phone || null, fee_cents: fee, active: form.has("active") });
      setEditing(null);
    }, "Entregador salvo.");
  }

  function generateCode(courier: CourierRow) {
    void act(async () => {
      const data = await requestJson<{ code: string; expires_at: string }>(`${base}/${courier.id}/pairing-code`, {});
      // The QR carries just the 6 digits: the app reads it and fills the pairing field.
      const qr = await QRCode.toDataURL(data.code, { width: 360, margin: 2, color: { dark: "#251c1a", light: "#ffffff" } });
      setNow(Date.now());
      setPairing({ courierId: courier.id, code: data.code, expiresAt: new Date(data.expires_at).getTime(), qr });
    });
  }

  function remove(courier: CourierRow) {
    if (!window.confirm(`Remover ${courier.name}? Os celulares pareados serão desconectados e o nome some das entregas antigas.`)) return;
    void act(async () => {
      await requestJson(`${base}/${courier.id}`, {}, "DELETE");
      if (pairing?.courierId === courier.id) setPairing(null);
    }, "Entregador removido.");
  }

  function disconnect(courier: CourierRow, device: DeviceRow) {
    void act(
      () => requestJson(`${base}/${courier.id}/devices/${device.id}`, {}, "DELETE").then(() => undefined),
      `Celular de ${courier.name} desconectado.`,
    );
  }

  const form = editing && (
    <form
      key={editing === "new" ? "new" : editing.id}
      className="admin-panel connected-panel form-stack"
      aria-label={editing === "new" ? "Novo entregador" : `Editar ${editing.name}`}
      onSubmit={(e) => {
        e.preventDefault();
        saveCourier(new FormData(e.currentTarget));
      }}
    >
      <h2>{editing === "new" ? "Novo entregador" : `Editar ${editing.name}`}</h2>
      <label className="form-label">
        Nome
        <input name="name" required minLength={2} maxLength={60} defaultValue={editing === "new" ? "" : editing.name} />
      </label>
      <div className="form-columns">
        <label className="form-label">
          WhatsApp
          <input
            name="phone"
            type="tel"
            inputMode="tel"
            autoComplete="off"
            placeholder="(15) 99999-9999"
            defaultValue={editing === "new" ? "" : (editing.phone ?? "")}
          />
        </label>
        <label className="form-label">
          Valor por entrega (R$)
          <input
            name="fee"
            inputMode="decimal"
            required
            placeholder="6,00"
            defaultValue={editing === "new" ? "" : feeInput(editing.fee_cents)}
          />
        </label>
      </div>
      <label className="checkbox-label">
        <input name="active" type="checkbox" defaultChecked={editing === "new" ? true : editing.active} /> Ativo
      </label>
      <p className="field-help">
        Mudar o valor depois não altera entregas já feitas: cada pedido guarda o valor da hora em que foi despachado.
      </p>
      <div className="connected-toolbar">
        <Button type="submit" disabled={working}>
          Salvar entregador
        </Button>
        <Button
          variant="outline"
          disabled={working}
          onClick={() => {
            setEditing(null);
            setError("");
          }}
        >
          Cancelar
        </Button>
      </div>
    </form>
  );

  return (
    <section className="couriers-admin">
      <div className="connected-toolbar">
        <p className="field-help">Cadastre quem faz as entregas e pareie o celular de cada um com um código.</p>
        <Button
          disabled={working}
          onClick={() => {
            setEditing("new");
            setError("");
          }}
        >
          Novo entregador
        </Button>
      </div>
      {loadError && (
        <div role="alert" className="notice">
          {loadError}{" "}
          <Button variant="outline" onClick={() => void load()}>
            Tentar novamente
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {note && <p role="status">{note}</p>}
      {form}
      {!couriers && !loadError && <p role="status">Carregando entregadores…</p>}
      {couriers && couriers.length === 0 && !editing && (
        <div className="admin-panel live-empty">
          <h2>Nenhum entregador cadastrado</h2>
          <p>Cadastre o primeiro para despachar pedidos e acompanhar as entregas.</p>
        </div>
      )}
      <ul className="courier-list">
        {couriers?.map((c) => {
          const own = devices.filter((d) => d.courier_id === c.id);
          const code = pairing?.courierId === c.id ? pairing : null;
          return (
            <li key={c.id} className="admin-panel courier-card">
              <div className="courier-card-head">
                <div>
                  <strong>{c.name}</strong>
                  <small>
                    {money(c.fee_cents)} por entrega
                    {c.phone ? ` · ${phoneText(c.phone)}` : ""}
                    {!c.active && " · inativo"}
                  </small>
                </div>
                <div className="courier-actions">
                  <Button
                    variant="outline"
                    disabled={working || !c.active}
                    title={c.active ? undefined : "Ative o entregador para gerar um código"}
                    onClick={() => generateCode(c)}
                  >
                    Gerar código
                  </Button>
                  {!c.active && <span className="field-help">Ative o entregador para gerar um código.</span>}
                  <Button
                    variant="ghost"
                    disabled={working}
                    aria-label={`Editar ${c.name}`}
                    onClick={() => {
                      setEditing(c);
                      setError("");
                    }}
                  >
                    Editar
                  </Button>
                  <Button variant="ghost" disabled={working} aria-label={`Remover entregador ${c.name}`} onClick={() => remove(c)}>
                    Remover entregador
                  </Button>
                </div>
              </div>
              {code && (
                <div className="pairing-box" role="group" aria-label={`Código de pareamento de ${c.name}`}>
                  <div>
                    <span className="field-help">Digite este código no app do entregador</span>
                    <strong className="pairing-code" aria-label={`Código ${code.code.split("").join(" ")}`}>
                      {code.code}
                    </strong>
                    <span className="field-help">Vale uma vez · expira em {countdown(code.expiresAt - now)}</span>
                  </div>
                  <img src={code.qr} alt={`QR do código ${code.code}`} width={140} height={140} />
                </div>
              )}
              {own.length > 0 ? (
                <ul className="device-list">
                  {own.map((d) => (
                    <li key={d.id}>
                      <span>
                        {d.platform === "android" ? "Celular Android" : "Link no navegador"} · {usedText(d.last_used_at)}
                      </span>
                      <Button
                        variant="ghost"
                        disabled={working}
                        aria-label={`Desconectar celular de ${c.name}`}
                        onClick={() => disconnect(c, d)}
                      >
                        Desconectar
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="field-help">Nenhum celular conectado.</p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
