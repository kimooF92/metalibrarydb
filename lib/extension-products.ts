import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { scrapedProducts } from "@/db/schema";
import { normalizeProductUrl } from "./url-parser";

export const extensionProductLookupLimit = 100;

export async function matchExtensionProducts(workspaceId:string, paths:string[]) {
  const urls = [...new Set(paths.slice(0,extensionProductLookupLimit).map(path=>normalizeProductUrl("https://"+path))
    .filter((url):url is string=>!!url))];
  if (!urls.length) return [];
  return db.select({
    id:scrapedProducts.id, url:scrapedProducts.url,
    title:sql<string>`left(${scrapedProducts.title},120)`,
    price:scrapedProducts.currentPrice, currency:scrapedProducts.currency,
  }).from(scrapedProducts).where(and(
    eq(scrapedProducts.workspaceId,workspaceId),
    eq(scrapedProducts.scrapeStatus,"success"),
    inArray(scrapedProducts.url,urls),
  )).limit(extensionProductLookupLimit);
}
