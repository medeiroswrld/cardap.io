"use client";
import { useEffect, useState } from "react";
import type { RealOrder } from "@/lib/connected-types";
import { channelNames, platformChannel } from "@/lib/order-board";
import { ApiRequestError, requestJson } from "@/lib/client-api";
import { Button } from "./ui/button";
import { Modal } from "./ui/dialog";

type Reason = { code: string; label: string };

// The generic message plus, when the platform refused, the platform's own words.
export function PlatformError({ error }: { error: { message: string; platformMessage?: string } | null }) {
  if (!error) return null;
  return (
    <div role="alert" className="form-error">
      <p>{error.message}</p>
      {error.platformMessage && <p className="platform-message">{error.platformMessage}</p>}
    </div>
  );
}

export function platformError(err: unknown) {
  return {
    message: (err as Error).message,
    platformMessage: err instanceof ApiRequestError ? err.platformMessage : undefined,
  };
}

// Cancel or refuse a platform order: the platform decides first, with one of its own reasons.
export function PlatformCancelDialog({
  restaurantId,
  order,
  refuse,
  onClose,
  onDone,
}: {
  restaurantId: string;
  order: RealOrder | null;
  refuse: boolean;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [reasons, setReasons] = useState<Reason[] | null>(null);
  const [error, setError] = useState<{ message: string; platformMessage?: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const orderId = order?.id;
  const url = orderId ? `/api/restaurants/${restaurantId}/orders/${orderId}/platform` : "";
  useEffect(() => {
    if (!url) return;
    let alive = true;
    queueMicrotask(() => {
      if (!alive) return;
      setReasons(null);
      setError(null);
      requestJson<{ reasons: Reason[] }>(url)
        .then((data) => alive && setReasons(data.reasons))
        .catch((err) => {
          if (!alive) return;
          setReasons([]);
          setError(platformError(err));
        });
    });
    return () => {
      alive = false;
    };
  }, [url]);
  const channel = order ? platformChannel(order) : null;
  const name = channel ? channelNames[channel] : "";
  return (
    <Modal
      open={!!order}
      onOpenChange={(isOpen) => {
        if (!isOpen && !submitting) onClose();
      }}
      title={refuse ? "Recusar pedido" : "Cancelar pedido"}
      description={`O pedido só é ${refuse ? "recusado" : "cancelado"} aqui depois que o ${name} aceitar. Escolha um dos motivos do ${name}.`}
    >
      {order && (
        <form
          className="form-stack"
          onSubmit={async (e) => {
            e.preventDefault();
            const code = String(new FormData(e.currentTarget).get("code") || "");
            const reason = reasons?.find((r) => r.code === code);
            if (!reason) return;
            setSubmitting(true);
            setError(null);
            try {
              const label = reason.label.trim();
              await requestJson(url, {
                action: "cancel",
                code: reason.code,
                reason: (label.length >= 3 ? label : `Motivo ${reason.code}`).slice(0, 300),
              });
              onClose();
              await onDone();
            } catch (err) {
              setError(platformError(err));
              await onDone();
            } finally {
              setSubmitting(false);
            }
          }}
        >
          {reasons === null ? (
            <p role="status">Carregando os motivos do {name}…</p>
          ) : reasons.length > 0 ? (
            <fieldset className="platform-cancel-reasons">
              <legend className="form-label">Motivo</legend>
              {reasons.map((r) => (
                <label key={r.code} className="checkbox-label">
                  <input type="radio" name="code" value={r.code} required /> {r.label}
                </label>
              ))}
            </fieldset>
          ) : (
            !error && <p>O {name} não informou motivos para este pedido. Tente de novo em instantes.</p>
          )}
          <PlatformError error={error} />
          <Button type="submit" disabled={submitting || !reasons?.length}>
            {submitting ? "Enviando…" : refuse ? "Recusar no " + name : "Cancelar no " + name}
          </Button>
        </form>
      )}
    </Modal>
  );
}
