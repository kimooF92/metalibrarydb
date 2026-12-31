const assert = require("node:assert/strict");
const {read,utils,CFB} = require("xlsx");
const {boundedMedia,safeFolder,safeMedia,headers,workbook,zip} = require("../src/export-files");

async function run() {
  const id = "123456789012345678901234";
  const formula = '=HYPERLINK("https://example.invalid")';
  const blob = await workbook([[id,"Winner",4,2,"2026-01-01","Yes","carousel",formula,"","","video\nimage"]]);
  const book = read(await blob.arrayBuffer(),{type:"array"});
  const sheet = book.Sheets.Ads;
  assert.deepEqual(utils.sheet_to_json(sheet,{header:1})[0],headers);
  assert.equal(sheet.A2.v,id);
  assert.equal(sheet.A2.t,"s");
  assert.equal(sheet.H2.v,formula);
  assert.equal(sheet.H2.f,undefined);
  assert.equal(sheet.K2.v,"video\nimage");

  const archive = await zip(new Map([["123-1.mp4",Uint8Array.of(1,2)],["123-2.png",Uint8Array.of(3)]]));
  const expanded = CFB.read(new Uint8Array(await archive.arrayBuffer()),{type:"array"});
  assert.deepEqual([...CFB.find(expanded,"123-1.mp4").content],[1,2]);
  assert.deepEqual([...CFB.find(expanded,"123-2.png").content],[3]);
  assert.equal(safeFolder("CON"),"ads");
  assert.doesNotMatch(safeFolder("../bad\\folder"),/[./\\]/);
  assert.equal(safeMedia({index:0,url:"https://fbcdn.net.example.invalid/a.mp4",filename:"123-1.mp4"},"123"),false);

  global.fetch = async () => new Response(Uint8Array.of(1,2,3),{headers:{"Content-Type":"video/mp4"}});
  await assert.rejects(boundedMedia("https://video.fbcdn.net/a.mp4",2,new AbortController().signal),/limit/i);
  assert.deepEqual([...await boundedMedia("https://video.fbcdn.net/a.mp4",3,new AbortController().signal)],[1,2,3]);
  console.log("Excel literal cells, archive contents, URL checks and ZIP size limits passed.");
}
run().catch(error=>{console.error(error);process.exitCode=1;});
