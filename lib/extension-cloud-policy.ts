import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { trackedPages } from "@/db/schema";
import {extensionPageMarker} from "./extension-advertiser";

// Completed import receipts survive process restarts and user edits to brand tags.
export function extensionCloudPage(pageId:SQL) {
  return sql`exists (select 1 from tracked_pages ep
    where ep.id = ${pageId} and right(ep.url, ${extensionPageMarker.length}) = ${extensionPageMarker}
    union all
    select 1 from creative_scans ec
    where ec.tracked_page_id = ${pageId}
    and starts_with(ec.config_snapshot, '{"source":"extension",'))`;
}

export async function isExtensionCloudPage(id:string) {
  const [row] = await db.select({id:trackedPages.id}).from(trackedPages)
    .where(sql`${trackedPages.id} = ${id} and ${extensionCloudPage(sql`${trackedPages.id}`)}`).limit(1);
  return !!row;
}
