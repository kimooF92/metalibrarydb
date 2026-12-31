const productionOrigin = "https://metalibrarydb.vercel.app";

export function extensionLaunchOrigin() {
  if (process.env.EXTENSION_SCANS_PAUSED === "true") return null;
  const configured = process.env.EXTENSION_PILOT_ORIGIN;
  if (!configured) return process.env.VERCEL_ENV === "preview" ? null : productionOrigin;
  if (process.env.VERCEL_ENV === "preview" && configured === productionOrigin) return null;

  const url = URL.parse(configured);
  return url?.protocol === "https:" && url.origin === configured ? url.origin : null;
}
