import { useState } from "react";
import { Download } from "lucide-react";
import { useToast } from "@/components/toast-context";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

export function ScriptExportMenu({ workspaceId, selectedIds }: { workspaceId: string; selectedIds: string[] }) {
  const { showToast } = useToast();
  const [exporting, setExporting] = useState(false);

  async function download(mode: "selected" | "saved") {
    if (exporting || (mode === "selected" && !selectedIds.length)) return;
    setExporting(true);
    try {
      const headers = new Headers({ "x-workspace-id": workspaceId });
      const request: RequestInit = { headers };
      if (mode === "selected") {
        headers.set("Content-Type", "application/json");
        request.method = "POST";
        request.body = JSON.stringify({ ids: selectedIds });
      }

      const response = await fetch("/api/scripts/export?lean=true", request);
      if (!response.ok) {
        const details = await response.json().catch(() => null);
        throw new Error(typeof details?.error === "string" ? details.error : "Try again.");
      }

      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = `${mode}-scripts.md`;
      link.hidden = true;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      const skipped = Number(response.headers.get("x-script-export-skipped"));
      showToast(skipped > 0
        ? { type: "warning", title: "Scripts downloaded", message: `${skipped} ${skipped === 1 ? "script had" : "scripts had"} no transcript text.` }
        : { type: "success", title: "Scripts downloaded" });
    } catch (error) {
      showToast({ type: "error", title: "Could not export scripts", message: error instanceof Error ? error.message : "Try again." });
    } finally {
      setExporting(false);
    }
  }

  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger render={<Button type="button" size="sm" variant="outline" />} disabled={exporting} aria-label="Export scripts">
      <Download aria-hidden="true" /> {exporting ? "Exporting…" : "Export"}
    </DropdownMenuTrigger>
    <DropdownMenuContent side="top" align="start" className="w-44">
      <DropdownMenuItem disabled={!selectedIds.length} onClick={() => { void download("selected"); }}>Export selected scripts</DropdownMenuItem>
      <DropdownMenuItem onClick={() => { void download("saved"); }}>Export saved scripts</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
}
