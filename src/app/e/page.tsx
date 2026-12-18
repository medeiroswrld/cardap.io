import type { Metadata } from "next";
import { CourierWebApp } from "@/components/couriers/courier-web-app";

export const metadata: Metadata = { title: "Minhas entregas · Fome Play" };

export default function Page() {
  return <CourierWebApp />;
}
