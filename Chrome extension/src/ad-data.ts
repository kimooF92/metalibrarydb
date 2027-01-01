export type Ad = {
  adArchiveId:string; captionPrefix:string; pageName:string|null; daysRunning:number|null;
  copiesCount:number|null; mediaType:string; startDate?:string|null; isActive?:boolean|null; destinationKind?:string;
  landingPath?:string|null; landingDomain?:string|null; assets?:{kind:string;index:number}[];
  thumbnailUrl?:string|null;
};

export function classify(ad:Ad) {
  if ((ad.daysRunning ?? 0) >= 25 || (ad.copiesCount ?? 0) >= 2) return "Winners";
  if (ad.daysRunning == null) return "Unknown";
  return ad.daysRunning >= 10 ? "Scaling" : "Testing";
}

export function landingPageUrl(path?:string|null) {
  if (!path || /^[/?#]/.test(path) || path.includes("\\") || path.includes("://")) return null;
  try {
    const url = new URL("https://"+path);
    return url.username || url.password ? null : url.href;
  } catch {
    return null;
  }
}
