import {useState,type ReactNode} from "react";
import {ArrowSquareOutIcon,FilmStripIcon,ImageSquareIcon,StackIcon} from "@phosphor-icons/react";
import {classify,landingPageUrl,type Ad} from "./ad-data";

export function CreativeThumbnail({src,format}:{src?:string|null;format:string}) {
  const [failed,setFailed] = useState<string>();
  return <div className="creative-thumb" aria-hidden="true">
    {src && failed !== src
      ? <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={()=>setFailed(src)}/>
      : format === "video" ? <FilmStripIcon size={23}/> : format === "carousel"
        ? <StackIcon size={23}/> : <ImageSquareIcon size={23}/>}
  </div>;
}

export function CreativeCard({ad,children}:{ad:Ad;children:ReactNode}) {
  const status = classify(ad);
  const format = ad.mediaType === "unknown" ? "" : ad.mediaType;
  const destination = ad.landingDomain || (ad.destinationKind === "messenger" ? "Messenger" : "");
  const landingUrl = landingPageUrl(ad.landingPath);
  const caption = ad.captionPrefix.trim();
  return <article className="creative-card">
    <div className="creative-content">
      <CreativeThumbnail src={ad.thumbnailUrl} format={ad.mediaType}/>
      <div className="copy">
        <div className="creative-facts">
          {status !== "Unknown" && <span className={"creative-status "+status}>{status === "Winners" ? "Winner" : status}</span>}
          {ad.daysRunning != null && <span>{ad.daysRunning} {ad.daysRunning === 1 ? "day" : "days"}</span>}
          {(ad.copiesCount ?? 0) > 1 && <span>{ad.copiesCount} copies</span>}
        </div>
        <b className="research-caption" dir="auto">{caption || destination || "Ad creative"}</b>
        {(format || (caption && destination)) && <small className="creative-context">
          {format && <span className="creative-format">{format}</span>}
          {caption && destination && <span className="creative-domain" title={destination} dir="auto">{destination}</span>}
        </small>}
      </div>
    </div>
    {landingUrl && <div className="research-actions">
      <a href={landingUrl} target="_blank" rel="noopener noreferrer">Open landing page <ArrowSquareOutIcon aria-hidden="true"/></a>
    </div>}
    {children}
  </article>;
}
