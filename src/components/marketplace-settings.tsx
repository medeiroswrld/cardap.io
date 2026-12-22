"use client";
import { useCallback, useEffect, useState } from "react";
import { apiErrorCode, requestJson } from "@/lib/client-api";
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
type Status = {
  links: Link[];
  ifoodAvailable: boolean;
  /** Conectar iFood is configured: the owner authorizes the store in the iFood Partner Portal. */
  ifoodConnect: boolean;
  /** connected: the restaurant's own iFood authorization holds; reconnect: it expired or was revoked. */
  ifoodConnection: "none" | "connected" | "reconnect";
  food99Available: boolean;
  food99FeePercent: number | null;
};
type ConnectStart = { userCode: string; verificationUrlComplete: string; expiresAt: string };

const NAMES: Record<Channel, string> = { ifood: "iFood", "99food": "99Food" };
const show = (n: number | null) => (n === null ? "" : String(n).replace(".", ","));
const when = (iso: string) =>
  new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const hour = (iso: string) => new Date(iso).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
const STORE_ID_HELP = "No Portal do Parceiro do iFood: Minha Loja → Loja → ID da loja.";

function LinkedStore({ name, link, error, children }: { name: string; link: Link; error: string; children: React.ReactNode }) {
  return (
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
      <div className="marketplace-actions">{children}</div>
    </>
  );
}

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
        <LinkedStore name={name} link={link} error={error}>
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
        </LinkedStore>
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

/**
 * iFood with Conectar iFood: the owner authorizes the Fome Play app in the iFood Partner Portal
 * (link code, then the authorization code back here) and the store is linked with that
 * authorization. Linking by store ID stays for stores authorized for the Fome Play app.
 */
function IfoodConnectBlock({
  status,
  link,
  endpoint,
  onStatus,
  busy,
}: {
  status: Status;
  link: Link | undefined;
  endpoint: string;
  onStatus: (s: Status) => void;
  busy: boolean;
}) {
  const [flow, setFlow] = useState<ConnectStart | null>(null);
  const [code, setCode] = useState("");
  // Stores the new authorization covers, while one is still to be picked.
  const [stores, setStores] = useState<string[]>([]);
  const [store, setStore] = useState("");
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const linked = link !== undefined && link.status !== "desvinculado";
  const disabled = busy || working;
  const connectUrl = `${endpoint}/connect`;

  async function attempt(action: () => Promise<void>) {
    setError("");
    setWorking(true);
    try {
      await action();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setWorking(false);
    }
  }

  const linkStore = async (storeId: string) => {
    onStatus(await requestJson<Status>(endpoint, { channel: "ifood", storeId }, "PUT"));
    setStores([]);
    setStore("");
  };

  const start = () =>
    void attempt(async () => {
      setFlow(await requestJson<ConnectStart>(connectUrl, {}, "POST"));
      setCode("");
      setStores([]);
    });

  function finish(e: React.FormEvent) {
    e.preventDefault();
    const authorizationCode = code.trim();
    if (!authorizationCode) return setError("Cole o código de autorização que o iFood mostrou.");
    void attempt(async () => {
      let answer: Status & { stores: string[] };
      try {
        answer = await requestJson<Status & { stores: string[] }>(connectUrl, { authorizationCode }, "PUT");
      } catch (err) {
        // An expired connection cannot be finished: back to the Conectar iFood button.
        if (apiErrorCode(err) === "CONNECT_EXPIRED") setFlow(null);
        throw err;
      }
      const { stores: found, ...next } = answer;
      // Connecting again: the linked store, when the authorization covers it or does not say. Else
      // its only store. Linked now, checked with the new authorization. A linked store the
      // authorization leaves out is never swapped silently: the owner picks below.
      const linkedId = linked ? link.external_store_id : null;
      const pick = linkedId
        ? found.length === 0 || found.includes(linkedId)
          ? linkedId
          : null
        : found.length === 1
          ? found[0]
          : null;
      setFlow(null);
      setCode("");
      setStores(found);
      setStore(pick ?? found[0] ?? "");
      onStatus(next);
      if (pick) await linkStore(pick);
    });
  }

  function cancelConnection() {
    if (!window.confirm("Cancelar a conexão com o iFood?")) return;
    void attempt(async () => {
      onStatus(await requestJson<Status>(`${endpoint}?channel=ifood`, {}, "DELETE"));
      setStores([]);
    });
  }

  const errorLine = error && (
    <p role="alert" className="form-error">
      {error}
    </p>
  );

  if (flow) {
    return (
      <form className="form-stack" onSubmit={finish}>
        <ol className="marketplace-steps">
          <li>Abra o iFood e entre com a conta do dono da loja.</li>
          <li>
            Confira se o código é <strong className="marketplace-code">{flow.userCode}</strong> e clique em Autorizar.
          </li>
          <li>Copie o código de autorização que o iFood mostrar e cole aqui.</li>
        </ol>
        <div className="marketplace-actions">
          <Button asChild variant="outline">
            <a href={flow.verificationUrlComplete} target="_blank" rel="noopener noreferrer">
              Abrir o iFood
            </a>
          </Button>
        </div>
        <label className="form-label">
          Código de autorização
          <input
            value={code}
            maxLength={512}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setCode(e.target.value)}
          />
        </label>
        <p className="field-help">Conclua até {hour(flow.expiresAt)}. Depois disso, comece de novo.</p>
        {errorLine}
        <div className="marketplace-actions">
          <Button type="submit" disabled={disabled}>
            {working ? "Conectando…" : "Concluir"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={working}
            onClick={() => {
              setFlow(null);
              setError("");
            }}
          >
            Cancelar
          </Button>
        </div>
      </form>
    );
  }

  if (linked && stores.length === 0) {
    return (
      <LinkedStore name="iFood" link={link} error={error}>
        {/* Also for a link in error: an authorization that does not cover the store is fixed the same way. */}
        {(status.ifoodConnection === "reconnect" || link.status === "erro") && (
          <Button type="button" disabled={disabled} onClick={start}>
            Conectar o iFood de novo
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          onClick={() => {
            if (!window.confirm("Desvincular a loja do iFood? Você deixará de receber os pedidos.")) return;
            void attempt(async () => onStatus(await requestJson<Status>(`${endpoint}?channel=ifood`, {}, "DELETE")));
          }}
        >
          Desvincular
        </Button>
      </LinkedStore>
    );
  }

  const storeForm = (showError: boolean) => (
    <form
      className="form-stack"
      onSubmit={(e) => {
        e.preventDefault();
        const storeId = store.trim();
        if (!storeId) return setError("Informe o ID da loja.");
        void attempt(() => linkStore(storeId));
      }}
    >
      {stores.length > 0 ? (
        <fieldset className="form-stack">
          <legend className="form-label">Loja no iFood</legend>
          {stores.map((id) => (
            <label key={id} className="checkbox-label">
              <input type="radio" name="ifood-store" value={id} checked={store === id} onChange={() => setStore(id)} /> {id}
            </label>
          ))}
        </fieldset>
      ) : (
        <label className="form-label">
          ID da loja no iFood
          <input value={store} maxLength={64} onChange={(e) => setStore(e.target.value)} />
        </label>
      )}
      {stores.length === 0 && <p className="field-help">{STORE_ID_HELP}</p>}
      {showError && errorLine}
      <div className="marketplace-actions">
        <Button type="submit" disabled={disabled}>
          Vincular
        </Button>
        {linked ? (
          <Button type="button" variant="ghost" disabled={disabled} onClick={start}>
            Conectar de novo
          </Button>
        ) : (
          status.ifoodConnection !== "none" && (
            <Button type="button" variant="ghost" disabled={disabled} onClick={cancelConnection}>
              Cancelar conexão
            </Button>
          )
        )}
      </div>
    </form>
  );

  // Connected (or connecting again with stores to pick): the store comes next.
  if (status.ifoodConnection === "connected" || stores.length > 0) {
    return (
      <>
        {linked && !stores.includes(link.external_store_id) ? (
          <p role="alert" className="form-error">
            A loja vinculada ({link.external_store_id}) não está nesta autorização do iFood. Escolha a loja que vai
            receber os pedidos ou conecte de novo com a conta do dono da loja vinculada.
          </p>
        ) : (
          <p className="notice small">iFood conectado. Agora escolha a loja que vai receber os pedidos.</p>
        )}
        {storeForm(true)}
      </>
    );
  }

  return (
    <>
      {status.ifoodConnection === "reconnect" && (
        <p role="alert" className="form-error">
          A autorização do iFood expirou ou foi revogada. Conecte o iFood de novo.
        </p>
      )}
      <p className="field-help">
        Você autoriza o Fome Play no Portal do Parceiro do iFood, com a conta do dono da loja, e os pedidos passam a
        chegar no quadro.
      </p>
      <div className="marketplace-actions">
        <Button type="button" disabled={disabled} onClick={start}>
          {working ? "Abrindo…" : "Conectar iFood"}
        </Button>
      </div>
      {errorLine}
      {status.ifoodAvailable && (
        <details>
          <summary>Já autorizou o Fome Play no iFood? Vincule pelo ID da loja</summary>
          {storeForm(false)}
        </details>
      )}
    </>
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
          {status.ifoodConnect ? (
            <div className="form-stack" aria-label="iFood">
              <h3>iFood</h3>
              <IfoodConnectBlock status={status} link={link("ifood")} endpoint={endpoint} onStatus={apply} busy={busy} />
            </div>
          ) : status.ifoodAvailable || link("ifood") ? (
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
