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
