// Brazilian phone typed by a customer -> the 10 or 11 digits (DDD + number) the server stores.
// Accepts what people paste from WhatsApp or the phone's autofill: +55, a trunk 0, spaces, dashes.

export const PHONE_MESSAGE = "Informe o WhatsApp com DDD, por exemplo (15) 99999-9999.";

export function normalizePhone(input: string): string {
  let digits = input.replace(/\D/g, "");
  if (digits.length >= 12 && digits.startsWith("55")) digits = digits.slice(2);
  digits = digits.replace(/^0+/, "");
  return digits;
}

export function isValidPhone(digits: string): boolean {
  return /^[1-9]{2}\d{8,9}$/.test(digits);
}

// Throws the customer-facing message when the number cannot be a Brazilian phone with DDD.
export function phoneForOrder(input: string): string {
  const digits = normalizePhone(input);
  if (!isValidPhone(digits)) throw new Error(PHONE_MESSAGE);
  return digits;
}

// Shown when the server rejects the checkout data (it never names the field).
export const checkoutInvalidText = (byCard: boolean) =>
  `Confira seus dados: nome, WhatsApp com DDD${byCard ? ", e-mail" : ""} e endereço de entrega.`;

// Phone stored on an order -> what the courier app links to. Platform orders may store the
// platform's relay number plus a localizer ("0800 705 0505 ID: 12345678", see the iFood adapter):
// the links use only the number's digits and the localizer is shown as text. A toll-free or
// non-geographic number (0800, 0300, 0500, 0900) is dialled as is and has no WhatsApp.
export function contactPhone(stored: string): { tel: string | null; whatsapp: string | null; localizer: string | null } {
  const match = /^(.*?)\s*ID:\s*(\S+)\s*$/i.exec(stored.trim());
  const number = match ? match[1] : stored;
  const localizer = match ? match[2] : null;
  const raw = number.replace(/\D/g, "");
  if (/^0[3589]00\d+$/.test(raw)) return { tel: raw, whatsapp: null, localizer };
  const digits = normalizePhone(number);
  if (!digits) return { tel: null, whatsapp: null, localizer };
  return { tel: `+55${digits}`, whatsapp: `55${digits}`, localizer };
}
