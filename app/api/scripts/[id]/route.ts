import { z } from "zod";
import { validateAdminRole } from "@/lib/api-guard";
import { getActiveWorkspace } from "@/lib/workspace-server";
import { getScript, getScriptTranscript, updateScriptCuration } from "@/lib/script-library";
import { scriptCuration } from "@/lib/script-taxonomy";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  const authError = await validateAdminRole(request);
  if (authError) return authError;
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) return Response.json({ error: "Script not found" }, { status: 404 });

  const workspace = await getActiveWorkspace(request);
  const script = new URL(request.url).searchParams.get("view") === "transcript"
    ? await getScriptTranscript(workspace.id, id)
    : await getScript(workspace.id, id);
  if (!script) return Response.json({ error: "Script not found" }, { status: 404 });
  return Response.json(script, { headers: { "Cache-Control": "private, no-store" } });
}

export async function PATCH(request: Request, { params }: Context) {
  const authError = await validateAdminRole(request);
  if (authError) return authError;
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) return Response.json({ error: "Script not found" }, { status: 404 });
  const changes = scriptCuration.safeParse(await request.json().catch(() => null));
  if (!changes.success) return Response.json({ error: "Invalid script changes" }, { status: 400 });

  const workspace = await getActiveWorkspace(request);
  const script = await updateScriptCuration(workspace.id, id, changes.data);
  if (!script) return Response.json({ error: "Script not found" }, { status: 404 });
  return Response.json(script);
}
