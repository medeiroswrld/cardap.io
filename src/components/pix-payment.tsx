"use client";
import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { copyText } from "@/lib/copy-text";
import { money } from "@/lib/utils";
import type { RealOrder } from "@/lib/connected-types";

export function PixPayment({ order }: { order: RealOrder }) {
  const [qr, setQr] = useState("");
  const [copy, setCopy] = useState<"" | "done" | "failed">("");
  const field = useRef<HTMLTextAreaElement>(null);
  const code = order.pix_code;
  useEffect(() => {
    if (!code) return;
    // 4 modules of white around the code, as the QR standard (ISO/IEC 18004) asks.
    QRCode.toDataURL(code, { margin: 4, width: 520 })
      .then(setQr)
      .catch(() => setQr(""));
  }, [code]);
  return (
    <section className="pix-payment" aria-label="Pagamento por Pix">
      <h3>Pague {money(order.total_cents)} no Pix</h3>
      <p>Seu pedido vai para a cozinha assim que o restaurante confirmar o pagamento.</p>
      {code ? (
        <>
          {qr && <img src={qr} alt="QR Code do Pix" width={260} height={260} />}
          <label className="form-label">
            Pix copia e cola
            <textarea ref={field} readOnly value={code} rows={3} onFocus={(e) => e.currentTarget.select()} />
          </label>
          <button
            type="button"
            className="button button-secondary"
            onClick={() =>
              void copyText(code, field.current).then((ok) => setCopy(ok ? "done" : "failed"))
            }
          >
            {copy === "done" ? "Código copiado" : "Copiar código Pix"}
          </button>
          {copy === "failed" && (
            <p className="notice" role="alert">
              Seu navegador não deixou copiar. O código acima já está selecionado: toque nele e escolha Copiar.
            </p>
          )}
        </>
      ) : (
        <p className="notice">O Pix pelo cardápio foi desligado. Fale com o restaurante para pagar.</p>
      )}
      {order.pix_whatsapp ? (
        <a className="button" href={order.pix_whatsapp} target="_blank" rel="noopener noreferrer">
          Enviar comprovante no WhatsApp
        </a>
      ) : (
        <p>Depois de pagar, envie o comprovante para o restaurante.</p>
      )}
    </section>
  );
}
