"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { requestJson } from "@/lib/client-api";
import { settlementText } from "@/lib/courier";
import { addDays, clampCashDay } from "@/lib/finance";
import { todayIn } from "../coupons-admin";
import { Button } from "../ui/button";

type Row = {
  courier_id: string;
  name: string;
  fee_per_delivery_cents: number;
  deliveries: number;
  failed_runs: number;
  fees_cents: number;
  cash_received_cents: number;
  cash_to_return_cents: number;
  settled: boolean;
  settlement_id: string | null;
};

export function CourierSettlement({ restaurantId, timezone }: { restaurantId: string; timezone: string }) {
  const base = `/api/restaurants/${restaurantId}/couriers/settlements`;
  const today = todayIn(timezone);
  const [day, setDay] = useState(today);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [working, setWorking] = useState<string | null>(null);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    setRows(null);
    try {
      const data = await requestJson<Row[]>(`${base}?day=${day}`);
      if (mine !== latest.current) return;
      setRows(data);
      setLoadError("");
    } catch (err) {
      if (mine === latest.current) setLoadError((err as Error).message);
    }
  }, [base, day]);
  useEffect(() => {
    queueMicrotask(() => void load());
  }, [load]);

  async function run(row: Row, work: () => Promise<void>, done: string) {
    setWorking(row.courier_id);
    setError("");
    setNote("");
    try {
      await work();
      setNote(done);
      await load();
    } catch (err) {
      setError((err as Error).message);
      await load();
    } finally {
      setWorking(null);
    }
  }

  const settle = (row: Row) =>
    run(
      row,
      () => requestJson(base, { courier_id: row.courier_id, day }).then(() => undefined),
      row.fees_cents > 0
        ? `Acerto de ${row.name} feito. A despesa foi lançada no Financeiro.`
        : `Acerto de ${row.name} feito.`,
    );
  const undo = (row: Row) => {
    if (!window.confirm(`Desfazer o acerto de ${row.name}? A despesa lançada no Financeiro será apagada.`)) return;
    void run(
      row,
      () => requestJson(`${base}?id=${row.settlement_id}`, {}, "DELETE").then(() => undefined),
      `Acerto de ${row.name} desfeito.`,
    );
  };

  return (
    <section className="fin-section">
      <div className="connected-toolbar">
        <label className="form-label inline-label">
          Dia
          <input
            type="date"
            value={day}
            min={addDays(today, -365)}
            max={today}
            onChange={(e) => {
              const next = clampCashDay(e.target.value, today);
              if (next) setDay(next);
            }}
          />
        </label>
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
      {!rows && !loadError && <p role="status">Carregando acerto…</p>}
      {rows && rows.length === 0 && (
        <div className="admin-panel live-empty">
          <h2>Nenhuma entrega neste dia</h2>
          <p>Quando houver entregas, cada motoboy aparece aqui com o que pagar e o dinheiro a devolver.</p>
        </div>
      )}
      <ul className="settlement-list">
        {rows?.map((row) => {
          const empty = row.deliveries === 0 && row.failed_runs === 0;
          return (
            <li key={row.courier_id} className="admin-panel settlement-card">
              <div className="settlement-head">
                <strong>{row.name}</strong>
                {row.settled && <span className="live-tag live-tag-ok">Acertado</span>}
              </div>
              <p className="settlement-text">
                {settlementText({
                  deliveries: row.deliveries,
                  fees_cents: row.fees_cents,
                  cash_received_cents: row.cash_received_cents,
                  cash_to_return_cents: row.cash_to_return_cents,
                  fee_per_delivery_cents: row.fee_per_delivery_cents,
                })}
              </p>
              {row.failed_runs > 0 && (
                <p className="field-help">
                  {row.failed_runs === 1
                    ? "1 pedido cancelado depois de sair está incluído."
                    : `${row.failed_runs} pedidos cancelados depois de sair estão incluídos.`}
                </p>
              )}
              {row.settled ? (
                <Button
                  variant="outline"
                  disabled={working !== null}
                  aria-label={`Desfazer acerto de ${row.name}`}
                  onClick={() => undo(row)}
                >
                  Desfazer acerto
                </Button>
              ) : (
                <Button
                  disabled={working !== null || empty}
                  aria-label={`Acertar ${row.name}`}
                  onClick={() => void settle(row)}
                >
                  Acertar
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
