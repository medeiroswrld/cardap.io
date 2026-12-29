import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { MenuApp } from "@/components/menu-app";
import { readCatalog } from "@/lib/catalog";
import { isCatalogSlug } from "@/lib/catalog-cache";
import { OwnThemeFlag } from "@/components/own-theme-flag";
import { DemoProvider } from "@/components/demo-provider";
import { ConnectedMenuProvider } from "@/components/connected-menu-provider";
import { DEMO_METADATA, restaurantMetadata } from "@/lib/restaurant-metadata";
import { tableNumber } from "@/lib/table-only";
export const dynamic = "force-dynamic";
export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  if (slug === "demo") return DEMO_METADATA;
  if (!isCatalogSlug(slug)) return {};
  try {
    const catalog = await readCatalog(slug);
    return catalog ? restaurantMetadata(catalog) : {};
  } catch {
    // The page itself reports the failure; metadata falls back to the root defaults.
    return {};
  }
}
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ mesa?: string | string[] }>;
}) {
  const { slug } = await params;
  const linkTable = tableNumber((await searchParams).mesa);
  if (slug === "demo")
    return (
      <DemoProvider>
        <MenuApp linkTable={linkTable} />
      </DemoProvider>
    );
  if (!isCatalogSlug(slug)) notFound();
  const catalog = await readCatalog(slug);
  if (!catalog) notFound();
  return (
    <>
      <OwnThemeFlag theme={catalog.restaurant.menu_theme} />
      <ConnectedMenuProvider catalog={catalog}>
        <MenuApp linkTable={linkTable} />
      </ConnectedMenuProvider>
    </>
  );
}
