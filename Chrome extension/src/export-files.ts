export type CreativeFile = {index:number; kind:string; url:string; filename:string};
export const folderKey = (workspaceId:string) => "export-folder:"+workspaceId;

export function safeFolder(value:string) {
  const name = value.replace(/[^\p{L}\p{N}_ -]+/gu,"-").trim().slice(0,64).trim();
  return !name || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name) ? "ads" : name;
}

export function safeMedia(file:CreativeFile, id:string) {
  let url:URL;
  try { url = new URL(file.url); } catch { return false; }
  return !!url && url.protocol === "https:" && !url.port && !url.username && !url.password &&
    (url.hostname === "fbcdn.net" || url.hostname.endsWith(".fbcdn.net")) &&
    Number.isInteger(file.index) && file.index >= 0 && file.index < 8 &&
    /^\d{1,24}-[1-8]\.(mp4|jpe?g|png|gif|webp)$/.test(file.filename) &&
    file.filename.startsWith(id+"-"+(file.index+1)+".");
}

export const headers = ["Ad ID","Status","Days Running","Copies","Start Date","Is Active",
  "Media Type","Ad Text","Landing URL","Ad Library Link","Media URL"];

export async function workbook(rows:(string|number|null)[][]) {
  const xlsx = await import("xlsx");
  const sheet = xlsx.utils.aoa_to_sheet([headers,...rows]);
  const book = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(book,sheet,"Ads");
  return new Blob([xlsx.write(book,{bookType:"xlsx",type:"array"})],
    {type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"});
}

export async function zip(entries:Map<string,Uint8Array>) {
  const CFB = await import("cfb");
  const archive = CFB.utils.cfb_new();
  for (const [name,bytes] of entries) CFB.utils.cfb_add(archive,name,bytes);
  const output = CFB.write(archive,{fileType:"zip",type:"array"});
  const bytes = output instanceof Uint8Array && output.buffer instanceof ArrayBuffer
    ? new Uint8Array(output.buffer,output.byteOffset,output.byteLength)
    : Uint8Array.from(output);
  return new Blob([bytes],{type:"application/zip"});
}

export async function boundedMedia(url:string, remaining:number, signal:AbortSignal) {
  const response = await fetch(url,{
    credentials:"omit",redirect:"error",signal:AbortSignal.any([signal,AbortSignal.timeout(25_000)]),
  });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > remaining ||
      !/^(image\/|video\/|application\/octet-stream)/i.test(response.headers.get("content-type") ?? ""))
    throw Error("Media unavailable or exceeds the ZIP limit");
  const reader = response.body.getReader();
  const chunks:Uint8Array[] = [];
  let size = 0;
  while (true) {
    const {done,value} = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > remaining) {
      await reader.cancel();
      throw Error("ZIP limit exceeded");
    }
    chunks.push(value);
  }
  if (!size) throw Error("Empty media");
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.byteLength; }
  return bytes;
}
