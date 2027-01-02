import { z } from "zod";
import { validateAdminRole } from "@/lib/api-guard";
import { getScriptExport, scriptExportLimits } from "@/lib/script-library";
import { getActiveWorkspace } from "@/lib/workspace-server";

const selectedScripts = z.object({ ids: z.array(z.uuid()).min(1).max(scriptExportLimits.selected) }).strict();
const noStore = { "Cache-Control": "private, no-store" };
const sizeError = "This export exceeds the 200-script or 2 MiB limit. Select fewer scripts and try again.";

function errorResponse(error: string, status: number) {
  return Response.json({ error }, { status, headers: noStore });
}

async function exportScripts(request: Request, ids?: string[]) {
  const workspace = await getActiveWorkspace(request);
  // Both modes, including lean=true, read only the headings and transcript text needed for Markdown.
  const result = await getScriptExport(workspace.id, ids);
  if (result.status === "missing") return errorResponse("Some selected scripts are unavailable in this workspace.", 404);
  if (result.status === "too-large") return errorResponse(sizeError, 413);
  if (!result.items.length) return errorResponse("There are no transcripts to export.", 404);

  const markdown = result.items.map(({ name, text }) => {
    const heading = name.replace(/\s+/g, " ").trim().replace(/[\\\x60*_[\]<>#&]/g, "\\$&");
    return `## ${heading || "Untitled product"}\n\n${text}`;
  }).join("\n\n---\n\n") + "\n";
  if (Buffer.byteLength(markdown) > scriptExportLimits.bytes) return errorResponse(sizeError, 413);

  return new Response(markdown, { headers: {
    ...noStore,
    "Content-Type": "text/markdown; charset=utf-8",
    "Content-Disposition": `attachment; filename="${ids ? "selected-scripts" : "saved-scripts"}.md"`,
    "X-Script-Export-Skipped": String(result.skipped),
  } });
}

export async function GET(request: Request) {
  const authError = await validateAdminRole(request);
  if (authError) return authError;
  return exportScripts(request);
}

export async function POST(request: Request) {
  const authError = await validateAdminRole(request);
  if (authError) return authError;
  const selection = selectedScripts.safeParse(await request.json().catch(() => null));
  if (!selection.success) return errorResponse("Select between 1 and 50 scripts to export.", 400);
  return exportScripts(request, selection.data.ids);
}
