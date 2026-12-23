"use client";
import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { copyText } from "@/lib/copy-text";
import { money } from "@/lib/utils";
import { paymentNoun, pixCustomerNote, pixPaid, waitsForPix } from "@/lib/pix-state";
import type { RealOrder } from "@/lib/connected-types";

// Whoever orders on the phone pays on it: the copy button comes first, the QR is for a second device.
function PixCode({ code }: { code: string }) {
  const [qr, setQr] = useState("");
  const [copy, setCopy] = useState<"" | "done" | "failed">("");
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    // 4 modules of white around the code, as the QR standard (ISO/IEC 18004) asks.
    QRCode.toDataURL(code, { margin: 4, width: 520 })
      .then(setQr)
      .catch(() => setQr(""));
  }, [code]);
  return (
    <>
      <button
        type="button"
        className="button button-primary"
        onClick={() => void copyText(code, field.current).then((ok) => setCopy(ok ? "done" : "failed"))}
      >
        {copy === "done" ? "Código copiado" : "Copiar código Pix"}
      </button>
      {copy === "failed" && (
        <p className="notice" role="alert">
          Seu navegador não deixou copiar. O código abaixo já está selecionado: toque nele e escolha Copiar.
        </p>
      )}
      {qr && <img src={qr} alt="QR Code do Pix" width={260} height={260} />}
      <label className="form-label">
        Pix copia e cola
        <textarea ref={field} readOnly value={code} rows={3} onFocus={(e) => e.currentTarget.select()} />
      </label>
    </>
  );
}

// The provider usually answers before this screen opens; after this long, something went wrong.
const SLOW_SECONDS = 20;
const PIX_SECONDS = 30 * 60;
// A last payment is confirmed (or the order closed) within a minute or two of the end of its time.
const LATE_SECONDS = 180;

export function timeLeft(seconds: number) {
  return seconds < 60 ? "menos de 1 minuto" : `${Math.floor(seconds / 60)} min`;
}

/** What the customer reads once nothing is left to pay, by Pix or card; null while it can still be paid. */
export function nothingToPay(order: RealOrder): string | null {
  const note = pixCustomerNote(order, money(order.total_cents));
  if (note) return note.text;
  // The order changed while this answer was being made: the next one, seconds from now, says it all.
  if (!waitsForPix(order))
    return pixPaid(order.pix_state) ? "Pagamento recebido. Seu pedido já vai para a cozinha." : "Atualizando o seu pedido…";
  const left = order.pix_seconds_left ?? null;
  if (left === null || left > 0) return null;
  return `O tempo para pagar acabou. Se você já pagou, ${
    left > -LATE_SECONDS
      ? "aguarde: a confirmação chega em instantes."
      : `fale com o restaurante: ele confere o ${paymentNoun(order)} e libera o pedido.`
  }`;
}

// The restaurant's payment account confirms it: no receipt to send, nobody to wait for.
function AutomaticPix({ order }: { order: RealOrder }) {
  const left = order.pix_seconds_left ?? null;
  const over = nothingToPay(order);
  if (over) return <p role="status">{over}</p>;
  if (!order.pix_code)
    return (
      <p role="status">
        {left !== null && left < PIX_SECONDS - SLOW_SECONDS
          ? "O Pix ainda não foi gerado. Estamos tentando de novo; se preferir, fale com o restaurante."
          : "Gerando o seu Pix…"}
      </p>
    );
  return (
    <>
      <p>
        Copie o código e pague no app do seu banco. O pagamento é confirmado sozinho e o pedido vai direto para a
        cozinha.
      </p>
      <PixCode code={order.pix_code} />
      {left !== null && <p>Este código vale por mais {timeLeft(left)}.</p>}
    </>
  );
}

export function PixPayment({ order }: { order: RealOrder }) {
  // Nothing to pay any more once it was paid (with another amount) or the time is over.
  const payable = waitsForPix(order) && (order.pix_seconds_left ?? 1) > 0;
  if (order.pix_state && order.pix_state !== "manual")
    return (
      <section className="pix-payment" aria-label="Pagamento por Pix">
        <h3>
          {payable ? "Pague " : "Pix de "}
          {money(order.total_cents)}
          {payable && " no Pix"}
        </h3>
        <AutomaticPix order={order} />
        {order.pix_whatsapp && (
          <a className="button button-outline" href={order.pix_whatsapp} target="_blank" rel="noopener noreferrer">
            Preciso de ajuda com o Pix
          </a>
        )}
      </section>
    );
  return (
    <section className="pix-payment" aria-label="Pagamento por Pix">
      <h3>Pague {money(order.total_cents)} no Pix</h3>
      <p>Seu pedido vai para a cozinha assim que o restaurante confirmar o pagamento.</p>
      {order.pix_code ? (
        <PixCode code={order.pix_code} />
      ) : (
        <p className="notice">O Pix pelo cardápio foi desligado. Fale com o restaurante para pagar.</p>
      )}
      {order.pix_whatsapp ? (
        <a className="button button-outline" href={order.pix_whatsapp} target="_blank" rel="noopener noreferrer">
          Enviar comprovante no WhatsApp
        </a>
      ) : (
        <p>Depois de pagar, envie o comprovante para o restaurante.</p>
      )}
    </section>
  );
}
