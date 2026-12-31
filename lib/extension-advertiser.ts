export const extensionPageMarker = "#mbr-extension";

export function cleanAdvertiserName(value:unknown) {
  if (typeof value !== "string") return "";
  const name = value.replace(/\s+/gu," ").trim();
  if (!name || /[\u0000-\u001f\u007f]/u.test(name) ||
      /^(?:(?:meta\s+)?ad library|bibliothèque publicitaire|مكتبة الإعلانات|facebook|meta|ads|results|search results|see more|view page)$/iu.test(name))
    return "";
  return Array.from(name).slice(0,120).join("");
}

export function advertiserFromTitle(title:string) {
  return cleanAdvertiserName(title.match(/^(.+?)\s+[|–—-]\s+(?:facebook|(?:meta\s+)?ad library|bibliothèque publicitaire)$/iu)?.[1]);
}
