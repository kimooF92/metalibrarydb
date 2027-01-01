import { redirect } from "next/navigation";
import { getServerSessionRole } from "@/lib/auth-server";
import { ScriptLibrary } from "@/components/scripts/script-library";

export default async function ScriptsPage() {
  const role = await getServerSessionRole();
  if (role !== "admin") redirect(role === "staff" ? "/products" : "/login");
  return <ScriptLibrary />;
}
