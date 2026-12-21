"use client";
import { useCallback, useEffect, useState } from "react";
import { requestJson } from "@/lib/client-api";
import { parseCommission } from "@/lib/finance";
import { Button } from "./ui/button";

type Channel = "ifood" | "99food";
type Link = {
  channel: Channel;
  external_store_id: string;
  status: "ativo" | "erro" | "desvinculado";
  last_event_at: string | null;
  last_error: string | null;
  pending_orders: number;
  failed_orders: number;
};
type Status = { links: Link[]; ifoodAvailable: boolean; food99Available: boolean; food99FeePercent: number | null };

const NAMES: Record<Channel, string> = { ifood: "iFood", "99food": "99Food" };
const show = (n: number | null) => (n === null ? "" : String(n).replace(".", ","));
const when = (iso: string) =>
  new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

function ChannelBlock({
  channel,
  link,
  endpoint,
  onStatus,
  busy,
}: {
  channel: Channel;
  link: Link | undefined;
  endpoint: string;
  onStatus: (s: Status) => void;
  busy: boolean;
}) {
  const [store, setStore] = useState("");
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const name = NAMES[channel];

  async function run(action: () => Promise<Status>) {
    setError("");
    setWorking(true);
    try {
      onStatus(await action());
      setStore("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setWorking(false);
    }
  }

  return (
    <div className="form-stack" aria-label={name}>
      <h3>{name}</h3>
      {link && link.status !== "desvinculado" ? (
        <>
          <p>
            Loja <strong>{link.external_store_id}</strong> · {link.status === "erro" ? "Com erro" : "Vinculada"}
          </p>
          <p className="field-help">
            {link.last_event_at ? `Último pedido: ${when(link.last_event_at)}` : "Nenhum pedido recebido ainda."}
          </p>
          {link.status === "erro" && (
            <p role="alert" className="form-error">
              {link.last_error || `Não foi possível falar com o ${name}. Confira a vinculação.`}
            </p>
          )}
          {link.failed_orders > 0 && (
            <p role="alert" className="form-error">
              {link.failed_orders === 1
                ? `1 pedido do ${name} não pôde ser lido nas últimas 24 horas.`
                : `${link.failed_orders} pedidos do ${name} não puderam ser lidos nas últimas 24 horas.`}
            </p>
          )}
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={busy || working}
            onClick={() => {
              if (!window.confirm(`Desvincular a loja do ${name}? Você deixará de receber os pedidos.`)) return;
              void run(() => requestJson<Status>(`${endpoint}?channel=${channel}`, {}, "DELETE"));
            }}
          >
            Desvincular
          </Button>
        </>
      ) : (
        <form
          className="form-stack"
          onSubmit={(e) => {
            e.preventDefault();
            const storeId = store.trim();
            if (!storeId) return setError("Informe o ID da loja.");
            void run(() => requestJson<Status>(endpoint, { channel, storeId }, "PUT"));
          }}
        >
          <label className="form-label">
            ID da loja no {name}
            <input value={store} maxLength={64} onChange={(e) => setStore(e.target.value)} />
          </label>
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
          <Button type="submit" disabled={busy || working}>
            Vincular
          </Button>
        </form>
      )}
    </div>
  );
}

export function MarketplaceSettings({ restaurantId, busy }: { restaurantId: string; busy: boolean }) {
  const endpoint = `/api/restaurants/${restaurantId}/marketplaces`;
  const [status, setStatus] = useState<Status | null>(null);
  const [loadError, setLoadError] = useState("");
  const [fee, setFee] = useState("");
  const [feeError, setFeeError] = useState("");
  const [feeSaved, setFeeSaved] = useState(false);
  const [feeWorking, setFeeWorking] = useState(false);

  const apply = useCallback((s: Status) => {
    setStatus(s);
    setFee(show(s.food99FeePercent));
  }, []);

  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    requestJson<Status>(endpoint)
      .then((s) => {
        if (!active) return;
        apply(s);
        setLoadError("");
      })
      .catch(() => {
        if (active) setLoadError("Não foi possível carregar as integrações agora.");
      });
    return () => {
      active = false;
    };
  }, [endpoint, apply, attempt]);

  async function saveFee(e: React.FormEvent) {
    e.preventDefault();
    setFeeError("");
    setFeeSaved(false);
    const parsed = parseCommission(fee);
    if (!parsed) return setFeeError("Informe uma comissão de 0 a 60%, com até 2 casas, ex.: 12,5.");
    setFeeWorking(true);
    try {
      apply(await requestJson<Status>(endpoint, { food99FeePercent: parsed.value }, "PATCH"));
      setFeeSaved(true);
    } catch (err) {
      setFeeError((err as Error).message);
    } finally {
      setFeeWorking(false);
    }
  }

  const link = (c: Channel) => status?.links.find((l) => l.channel === c);

  return (
    <section className="admin-panel connected-panel form-stack" aria-labelledby="marketplaces-title">
      <h2 id="marketplaces-title">iFood e 99Food</h2>
      <p className="field-help">Receba os pedidos do iFood e da 99Food direto no quadro de pedidos, sem digitar nada.</p>
      {loadError && (
        <p role="alert" className="form-error">
          {loadError}{" "}
          <Button type="button" variant="ghost" onClick={() => setAttempt((n) => n + 1)}>
            Tentar de novo
          </Button>
        </p>
      )}
      {status && (
        <>
          {status.ifoodAvailable || link("ifood") ? (
            <ChannelBlock channel="ifood" link={link("ifood")} endpoint={endpoint} onStatus={apply} busy={busy} />
          ) : (
            <div className="form-stack">
              <h3>iFood</h3>
              <p className="field-help">Em breve</p>
            </div>
          )}
          {status.food99Available ? (
            <>
              <ChannelBlock channel="99food" link={link("99food")} endpoint={endpoint} onStatus={apply} busy={busy} />
              <form className="form-stack" onSubmit={(e) => void saveFee(e)}>
                <label className="form-label">
                  Comissão da 99Food (%)
                  <input
                    inputMode="decimal"
                    value={fee}
                    placeholder="Não informada"
                    onChange={(e) => setFee(e.target.value)}
                  />
                </label>
                <p className="field-help">
                  Usamos só para estimar a comissão no financeiro. Deixe em branco para não mostrar.
                </p>
                {feeError && (
                  <p role="alert" className="form-error">
                    {feeError}
                  </p>
                )}
                {feeSaved && <p className="notice small">Comissão salva.</p>}
                <Button type="submit" disabled={busy || feeWorking}>
                  Salvar comissão
                </Button>
              </form>
            </>
          ) : (
            <div className="form-stack">
              <h3>99Food</h3>
              <p className="field-help">Em breve</p>
            </div>
          )}
        </>
      )}
    </section>
  );
}
