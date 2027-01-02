import { validateAdminRole } from "@/lib/api-guard";
import { getActiveWorkspace } from "@/lib/workspace-server";
import { listScripts, parseScriptCursor, scriptFilters } from "@/lib/script-library";

export async function GET(request: Request) {
  const authError = await validateAdminRole(request);
  if (authError) return authError;

  const filters = scriptFilters.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!filters.success) return Response.json({ error: "Invalid script filters" }, { status: 400 });
  const cursor = parseScriptCursor(filters.data.cursor, filters.data);
  if (cursor === null) return Response.json({ error: "Invalid script cursor" }, { status: 400 });

  const workspace = await getActiveWorkspace(request);
  return Response.json(await listScripts(workspace.id, filters.data, cursor), {
    headers: { "Cache-Control": "private, no-store" },
  });
}
