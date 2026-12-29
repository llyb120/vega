import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { strToU8, zipSync } from "fflate";
import sharp from "sharp";
import { createBufferXlsxSource, formatXlsxMarkdown, parseXlsxBuffer, parseXlsxSource, type XlsxByteSource } from "../server/core/xlsx";
import { Tools } from "../server/core/tools";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { createProgressWatchdog, specialistSystemPrompt } from "../server/core/agent-phase";
import { EMPLOYEE_SCENE_RULES } from "../server/core/prompt";

async function makePng(width: number, height: number, r: number, g: number, b: number): Promise<Uint8Array> {
  const buf = await sharp({
    create: { width, height, channels: 3, background: { r, g, b } },
  })
    .png()
    .toBuffer();
  return new Uint8Array(buf);
}

async function buildRichTestWorkbook(): Promise<Uint8Array> {
  const imgFloating = await makePng(64, 32, 220, 40, 40);
  const imgDisp = await makePng(48, 24, 40, 180, 60);
  const imgRich = await makePng(36, 18, 40, 90, 220);
  const imgUnanchored = await makePng(20, 20, 200, 160, 20);

  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
</Types>`),
    "xl/workbook.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Top charts走查单" sheetId="1" r:id="rId1"/>
    <sheet name="月度走查" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`),
    "xl/sharedStrings.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="10" uniqueCount="10">
  <si><t>组件类型</t></si>
  <si><t>问题描述</t></si>
  <si><t>问题截图</t></si>
  <si><t>优先级</t></si>
  <si><t>可视化图表</t></si>
  <si><r><t>折线图hover态线不统一</t></r><r><t>_x000A_标准应为实线</t></r></si>
  <si><t>P0</t></si>
  <si><t>X轴字号不一致</t></si>
  <si><t>P1</t></si>
  <si><t>大宽表箭头颜色</t></si>
</sst>`),
    "xl/styles.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cellXfs count="2">
    <xf numFmtId="0"/>
    <xf numFmtId="14"/>
  </cellXfs>
</styleSheet>`),
    // Sheet 1: floating drawing image on C2, WPS DISPIMG on C3, RichData image on C4, vertical merge A2:A3, date on E2, comment on B2
    "xl/worksheets/sheet1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
           xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
      <c r="D1" t="s"><v>3</v></c>
      <c r="E1" t="inlineStr"><is><t>日期</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>4</v></c>
      <c r="B2" t="s"><v>5</v></c>
      <c r="D2" t="s"><v>6</v></c>
      <c r="E2" s="1"><v>46023</v></c>
    </row>
    <row r="3">
      <c r="B3" t="s"><v>7</v></c>
      <c r="C3" t="str"><f>_xlfn.DISPIMG("ID_WPS_001",1)</f><v>=DISPIMG("ID_WPS_001",1)</v></c>
      <c r="D3" t="s"><v>8</v></c>
    </row>
    <row r="4">
      <c r="A4" t="s"><v>9</v></c>
      <c r="B4" t="inlineStr"><is><t>箭头统一换黑色</t></is></c>
      <c r="C4" t="e" vm="1"><v>#VALUE!</v></c>
      <c r="D4" t="s"><v>6</v></c>
    </row>
  </sheetData>
  <mergeCells count="1">
    <mergeCell ref="A2:A3"/>
  </mergeCells>
  <drawing r:id="rIdDrawing"/>
</worksheet>`),
    "xl/worksheets/_rels/sheet1.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdDrawing" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>
  <Relationship Id="rIdComments" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../comments1.xml"/>
</Relationships>`),
    "xl/drawings/drawing1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
          xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <xdr:twoCellAnchor>
    <xdr:from><xdr:col>2</xdr:col><xdr:row>1</xdr:row></xdr:from>
    <xdr:to><xdr:col>3</xdr:col><xdr:row>2</xdr:row></xdr:to>
    <xdr:pic>
      <xdr:nvPicPr><xdr:cNvPr id="2" name="Picture 1" descr="hover态截图"/></xdr:nvPicPr>
      <xdr:blipFill><a:blip r:embed="rIdImg1"/></xdr:blipFill>
    </xdr:pic>
  </xdr:twoCellAnchor>
</xdr:wsDr>`),
    "xl/drawings/_rels/drawing1.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
</Relationships>`),
    "xl/comments1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <commentList>
    <comment ref="B2"><text><t>设计师重点确认</t></text></comment>
  </commentList>
</comments>`),
    // WPS / Tencent Docs embedded cell image mapping
    "xl/cellimages.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<etc:cellImages xmlns:etc="http://www.wps.cn/officeDocument/2017/etCustomData"
                xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
                xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <etc:cellImage>
    <xdr:pic>
      <xdr:nvPicPr><xdr:cNvPr id="10" name="ID_WPS_001"/></xdr:nvPicPr>
      <xdr:blipFill><a:blip r:embed="rIdDisp1"/></xdr:blipFill>
    </xdr:pic>
  </etc:cellImage>
</etc:cellImages>`),
    "xl/_rels/cellimages.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdDisp1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image2.png"/>
</Relationships>`),
    // Microsoft 365 RichData cell image mapping (vm="1" -> rv[0] -> rel[0] -> media/image3.png)
    "xl/metadata.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<metadata xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <valueMetadata count="1"><bk><rc t="1" v="0"/></bk></valueMetadata>
</metadata>`),
    "xl/richData/rdrichvalue.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<rvData xmlns="http://schemas.microsoft.com/office/spreadsheetml/2017/richdata">
  <rv s="0"><v>0</v><v>5</v></rv>
</rvData>`),
    "xl/richData/richValueRel.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<richValueRels xmlns="http://schemas.microsoft.com/office/spreadsheetml/2022/richvaluerel"
               xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <rel r:id="rIdRich1"/>
</richValueRels>`),
    "xl/richData/_rels/richValueRel.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdRich1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image3.png"/>
</Relationships>`),
    // Sheet 2: simple text sheet
    "xl/worksheets/sheet2.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>月份</t></is></c>
      <c r="B1" t="inlineStr"><is><t>结论</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>11-12月</t></is></c>
      <c r="B2" t="inlineStr"><is><t>无 Top Charts P0</t></is></c>
    </row>
  </sheetData>
</worksheet>`),
    "xl/media/image1.png": imgFloating,
    "xl/media/image2.png": imgDisp,
    "xl/media/image3.png": imgRich,
    "xl/media/image4.png": imgUnanchored,
  };

  return zipSync(files);
}

test("parseXlsxBuffer extracts text, merges, dates, comments, and all 3 embedded image anchor formats", async () => {
  const xlsx = await buildRichTestWorkbook();
  const wb = parseXlsxBuffer(xlsx);

  assert.equal(wb.sheets.length, 2);
  const s1 = wb.sheets[0];
  assert.equal(s1.name, "Top charts走查单");
  assert.equal(s1.images.length, 3);

  // Floating drawing image anchored to C2
  assert.deepEqual(
    s1.images.map((im) => ({ cellRef: im.cellRef, source: im.source, mediaPath: im.mediaPath })),
    [
      { cellRef: "C2", source: "drawing", mediaPath: "xl/media/image1.png" },
      { cellRef: "C3", source: "dispimg", mediaPath: "xl/media/image2.png" },
      { cellRef: "C4", source: "richdata", mediaPath: "xl/media/image3.png" },
    ],
  );

  // Vertical merge A2:A3 propagates group label into row 3, comment preserved on B2, Excel date formatted on E2
  const row2 = s1.rows.find((r) => r.row === 2)!;
  const row3 = s1.rows.find((r) => r.row === 3)!;
  assert.match(row2.cells.get(2) || "", /折线图hover态线不统一\n标准应为实线 \[批注: 设计师重点确认\]/);
  assert.equal(row2.cells.get(5), "2026-01-01");
  assert.equal(row3.cells.get(1), "↳(可视化图表)");
  // DISPIMG formula text suppressed once bound as image
  assert.equal(row3.cells.get(3), undefined);

  // Unanchored media kept in fallback list
  assert.deepEqual(wb.unanchoredMedia, ["xl/media/image4.png"]);
});

test("Tools.read natively parses .xlsx workbooks, filters by sheet, and materializes inspectable image blobs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-xlsx-read-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const xlsxPath = join(dir, "design-review.xlsx");
    const xlsxBytes = await buildRichTestWorkbook();
    await writeFile(xlsxPath, xlsxBytes);

    const cfg: any = {
      scenes: { lightweight: ["fixture/light"], computer: ["fixture/light"] },
      provider: {
        fixture: {
          api: "openai-completions",
          baseURL: "http://127.0.0.1:1",
          models: { light: { limit: { context: 128000, output: 4096 }, modalities: { input: ["text", "image"] } } },
        },
      },
    };
    await store.put("config", cfg);
    const session = await store.newSession({ cwd: dir, scene: "computer", model: "fixture/light" });
    const tools = await Tools.create(engine, session, cfg, new AbortController().signal, () => {});
    const model = await engine.catalog.resolve(cfg, "fixture/light");

    // 1) Read full workbook with sheet filter
    const res = await tools.execute(
      { id: "r-xlsx", name: "read", arguments: { path: xlsxPath, sheet: "Top charts走查单" } },
      model,
    );
    assert.equal(res.error, undefined);
    assert.equal(res.value.format, "xlsx");
    assert.deepEqual(res.value.selectedSheets, ["Top charts走查单"]);
    assert.equal(res.value.imageCount, 3);
    assert.match(res.value.text, /\| 2 \| 可视化图表 \| 折线图hover态线不统一 ↵ 标准应为实线 \[批注: 设计师重点确认\] \| \[img: \/api\/files\/[^\]]+ 64x32\] \| P0 \| 2026-01-01 \|/);
    assert.match(res.value.text, /\| 3 \| ↳\(可视化图表\) \| X轴字号不一致 \| \[img: \/api\/files\/[^\]]+ 48x24\] \| P1 \|/);
    assert.match(res.value.text, /\| 4 \| 大宽表箭头颜色 \| 箭头统一换黑色 \| \[img: \/api\/files\/[^\]]+ 36x18\] \| P0 \|/);

    // 2) Follow-up read on an extracted image file returns high-res pixels & dimensions
    const fileMatch = /\/api\/files\/[A-Za-z0-9_./%-]+\.(?:png|jpe?g|webp|gif)/.exec(res.value.text);
    assert.ok(fileMatch, "extracted image file URL should be present");
    const imgRes = await tools.execute(
      { id: "r-img", name: "read", arguments: { path: fileMatch[0] } },
      model,
    );
    assert.equal(imgRes.error, undefined);
    assert.equal(imgRes.value.width, 64);
    assert.equal(imgRes.value.height, 32);
    assert.equal(imgRes.images?.length, 1);

    // 3) Read second sheet by 1-based index
    const res2 = await tools.execute(
      { id: "r-xlsx-2", name: "read", arguments: { path: xlsxPath, sheet: "2" } },
      model,
    );
    assert.deepEqual(res2.value.selectedSheets, ["月度走查"]);
    assert.match(res2.value.text, /无 Top Charts P0/);

    // 4) Stored .xlsx blob attachment (/api/blobs/...) also parses natively
    const xlsxBlobId = await store.blob(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      Buffer.from(xlsxBytes),
    );
    await store.grantBlob(xlsxBlobId, session.id);
    const blobRead = await tools.execute(
      { id: "r-blob-xlsx", name: "read", arguments: { path: `/api/blobs/${xlsxBlobId}`, sheet: "1", crop: {x:2,y:1,width:3,height:4} } },
      model,
    );
    assert.equal(blobRead.value.format, "xlsx");
    assert.equal(blobRead.value.imageCount, 3);
    assert.match(blobRead.text!, /已忽略 crop/);
    assert.match(blobRead.text!, /读取.*图片/);
    const genericId = await store.blob("application/zip",Buffer.from(xlsxBytes));
    await store.grantBlob(genericId,session.id);
    const genericArgs = {path:`/api/blobs/${genericId}`,crop:{x:2,y:1,width:3,height:4}};
    await assert.rejects(tools.execute({id:"wrong-sheet",name:"read",arguments:{...genericArgs,sheet:"nonexistent"}},model),/Worksheet.*not found/);
    const partial = await tools.execute({id:"sheet-lines",name:"read",arguments:{...genericArgs,sheet:"2",ranges:[{offset:1,limit:1}]}},model);
    assert.deepEqual(partial.value.selectedSheets,["月度走查"]); assert.match(partial.text!,/已忽略 crop/);
    assert.equal(partial.value.slices[0].endLine,1);
    const fakePath = join(dir,"fake.xlsx"); await writeFile(fakePath,"not a workbook");
    await assert.rejects(tools.execute({id:"fake-sheet",name:"read",arguments:{...genericArgs,path:fakePath}},model),/ZIP|xlsx/i);
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("browser_agent progress guard recognizes reading distinct sheets/crops of the same file as progress", () => {
  const guard = createProgressWatchdog({ role: "browser_agent", nudgeAfter: 1, breakAfterNudge: 1 });
  const r1 = guard.observe(
    [{ name: "read", arguments: { path: "/tmp/sheet.xlsx", sheet: "Sheet1" } }],
    [{ value: { path: "/tmp/sheet.xlsx", text: "ok" } }],
  );
  assert.equal(r1.action, "ok");

  const r2 = guard.observe(
    [{ name: "read", arguments: { path: "/tmp/sheet.xlsx", sheet: "Sheet2" } }],
    [{ value: { path: "/tmp/sheet.xlsx", text: "ok" } }],
  );
  assert.equal(r2.action, "ok");

  const r3 = guard.observe(
    [{ name: "read", arguments: { path: "/api/blobs/img1", crop: { x: 0, y: 0, width: 400, height: 400 } } }],
    [{ value: { path: "/api/blobs/img1" } }],
  );
  assert.equal(r3.action, "ok");

  const r4 = guard.observe(
    [{ name: "read", arguments: { path: "/api/blobs/img1", crop: { x: 400, y: 0, width: 400, height: 400 } } }],
    [{ value: { path: "/api/blobs/img1" } }],
  );
  assert.equal(r4.action, "ok");
});

test("parseXlsxSource selectively reads only target sheet and skips huge unrelated sheets' media", async () => {
  const smallPng = await makePng(32, 16, 20, 120, 220);
  // 256 KiB stored pseudo-image payload on an unrelated sheet (valid PNG header + large trailing chunk)
  const hugePng = new Uint8Array(256 * 1024);
  hugePng.set(smallPng, 0);

  const files: Record<string, Uint8Array> = {
    "xl/workbook.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="历史月度走查" sheetId="1" r:id="rId1"/>
    <sheet name="Top charts走查单" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`),
    "xl/worksheets/sheet1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
           xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>历史记录</t></is></c></row></sheetData>
  <drawing r:id="rIdD1"/>
</worksheet>`),
    "xl/worksheets/_rels/sheet1.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdD1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>
</Relationships>`),
    "xl/drawings/drawing1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
          xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <xdr:twoCellAnchor>
    <xdr:from><xdr:col>1</xdr:col><xdr:row>0</xdr:row></xdr:from>
    <xdr:to><xdr:col>2</xdr:col><xdr:row>1</xdr:row></xdr:to>
    <xdr:pic><xdr:nvPicPr><xdr:cNvPr id="1" name="Huge"/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rIdHuge"/></xdr:blipFill></xdr:pic>
  </xdr:twoCellAnchor>
</xdr:wsDr>`),
    "xl/drawings/_rels/drawing1.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdHuge" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/huge.png"/>
</Relationships>`),
    "xl/worksheets/sheet2.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
           xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Segment</t></is></c>
      <c r="B1" t="inlineStr"><is><t>无需换行</t></is></c>
    </row>
  </sheetData>
  <drawing r:id="rIdD2"/>
</worksheet>`),
    "xl/worksheets/_rels/sheet2.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdD2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing2.xml"/>
</Relationships>`),
    "xl/drawings/drawing2.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
          xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <xdr:twoCellAnchor>
    <xdr:from><xdr:col>2</xdr:col><xdr:row>0</xdr:row></xdr:from>
    <xdr:to><xdr:col>3</xdr:col><xdr:row>1</xdr:row></xdr:to>
    <xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="Target"/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rIdSmall"/></xdr:blipFill></xdr:pic>
  </xdr:twoCellAnchor>
</xdr:wsDr>`),
    "xl/drawings/_rels/drawing2.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdSmall" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/small.png"/>
</Relationships>`),
    // Put huge.png first (stored) and small.png later so we also verify ZIP stored (method=0) & selective skipping.
    "xl/media/huge.png": hugePng,
    "xl/media/small.png": smallPng,
  };

  // Store with level=0 to keep huge.png truly 256 KiB in the archive
  const archive = zipSync(files, { level: 0 });
  const rawSource = createBufferXlsxSource(archive);
  let bytesRead = 0;
  const trackingSource: XlsxByteSource = {
    size: rawSource.size,
    async read(offset: number, length: number) {
      const chunk = await rawSource.read(offset, length);
      bytesRead += chunk.byteLength;
      return chunk;
    },
  };

  // 1) Selecting only "Top charts走查单" succeeds even with a tight 64 KiB extraction budget
  // and skips reading the 256 KiB image from "历史月度走查".
  const wbSelected = await parseXlsxSource(trackingSource, {
    sheet: "Top charts走查单",
    maxExtractedBytes: 64 * 1024,
  });
  assert.equal(wbSelected.sheets.length, 2);
  assert.equal(wbSelected.sheets[0].loaded, false);
  assert.equal(wbSelected.sheets[1].loaded, true);
  assert.equal(wbSelected.sheets[1].images.length, 1);
  assert.equal(wbSelected.sheets[1].images[0].mediaPath, "xl/media/small.png");
  assert.equal(wbSelected.media.size, 1);
  assert.ok(wbSelected.media.has("xl/media/small.png"));
  assert.ok(!wbSelected.media.has("xl/media/huge.png"));
  assert.ok(bytesRead < archive.byteLength / 2, `expected selective read (< ${archive.byteLength / 2}B), got ${bytesRead}B`);

  const mdSelected = formatXlsxMarkdown(wbSelected, {
    path: "/tmp/big.xlsx",
    sheet: "Top charts走查单",
    imagesByMedia: new Map([["xl/media/small.png", { url: "/api/blobs/b1", mime: "image/png", width: 32, height: 16 }]]),
  });
  assert.match(mdSelected.text, /\[1\] 历史月度走查 \(not loaded\)/);
  assert.match(mdSelected.text, /\[img: \/api\/blobs\/b1 32x16\]/);

  // 2) Reading without `sheet` when total media exceeds budget gracefully defers media instead of throwing,
  // preserving text & image anchors across all sheets and guiding caller to pass `sheet`.
  const wbDeferred = await parseXlsxSource(createBufferXlsxSource(archive), {
    maxExtractedBytes: 64 * 1024,
  });
  assert.equal(wbDeferred.mediaDeferred, true);
  assert.equal(wbDeferred.media.size, 0);
  assert.equal(wbDeferred.sheets[0].images.length, 1);
  assert.equal(wbDeferred.sheets[1].images.length, 1);
  assert.ok(wbDeferred.warnings.some((w) => w.includes("sheet=")));

  const mdDeferred = formatXlsxMarkdown(wbDeferred, {
    path: "/tmp/big.xlsx",
    imagesByMedia: new Map(),
  });
  assert.match(mdDeferred.text, /pass sheet="Top charts走查单" to load/);
  assert.match(mdDeferred.text, /无需换行/);
});

test("browser_agent prompt forbids CSV fallback for sheets with images and requires re-checking downloads", () => {
  const prompt = specialistSystemPrompt("browser_agent", {});
  assert.match(prompt, /严禁改选导出 `\.csv`/);
  assert.match(prompt, /必须再次调用 `browser_debug\(kind="downloads"\)` 复查/);
});

/** Workbook with a heavy unrelated tab, a target tab with one screenshot, and stored media so sizes stay real. */
async function buildRemoteRangeWorkbook(): Promise<Uint8Array> {
  const targetPng = await makePng(120, 60, 200, 30, 30);
  // 300 KiB of incompressible noise stands in for hundreds of historical screenshots on an unrelated tab.
  const noise = randomBytes(300 * 1024);
  const hugePng = new Uint8Array(targetPng.length + noise.length);
  hugePng.set(targetPng, 0);
  hugePng.set(noise, targetPng.length);

  const files: Record<string, Uint8Array> = {
    "xl/workbook.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="历史归档" sheetId="1" r:id="rId1"/>
    <sheet name="Top charts走查单" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`),
    "xl/worksheets/sheet1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
           xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>历史</t></is></c></row></sheetData>
  <drawing r:id="rIdD1"/>
</worksheet>`),
    "xl/worksheets/_rels/sheet1.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdD1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>
</Relationships>`),
    "xl/drawings/drawing1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
          xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <xdr:twoCellAnchor>
    <xdr:from><xdr:col>1</xdr:col><xdr:row>0</xdr:row></xdr:from>
    <xdr:to><xdr:col>2</xdr:col><xdr:row>1</xdr:row></xdr:to>
    <xdr:pic><xdr:nvPicPr><xdr:cNvPr id="1" name="Huge"/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rIdHuge"/></xdr:blipFill></xdr:pic>
  </xdr:twoCellAnchor>
</xdr:wsDr>`),
    "xl/drawings/_rels/drawing1.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdHuge" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/huge.png"/>
</Relationships>`),
    "xl/worksheets/sheet2.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
           xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>组件</t></is></c>
      <c r="B1" t="inlineStr"><is><t>问题</t></is></c>
      <c r="C1" t="inlineStr"><is><t>截图</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>折线图</t></is></c>
      <c r="B2" t="inlineStr"><is><t>hover 线不统一</t></is></c>
    </row>
  </sheetData>
  <drawing r:id="rIdD2"/>
</worksheet>`),
    "xl/worksheets/_rels/sheet2.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdD2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing2.xml"/>
</Relationships>`),
    "xl/drawings/drawing2.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
          xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <xdr:twoCellAnchor>
    <xdr:from><xdr:col>2</xdr:col><xdr:row>1</xdr:row></xdr:from>
    <xdr:to><xdr:col>3</xdr:col><xdr:row>2</xdr:row></xdr:to>
    <xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="Target"/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rIdTarget"/></xdr:blipFill></xdr:pic>
  </xdr:twoCellAnchor>
</xdr:wsDr>`),
    "xl/drawings/_rels/drawing2.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdTarget" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/target.png"/>
</Relationships>`),
    "xl/media/huge.png": hugePng,
    "xl/media/target.png": targetPng,
  };
  // >500 media entries is what makes a full-workbook read defer images instead of decompressing them.
  for (let i = 0; i < 501; i++) files[`xl/media/hist-${i}.png`] = targetPng;
  return zipSync(files, { level: 0 });
}
test("browser_download(sheet=…) reads a slow in-progress .xlsx remotely over HTTP Range, lists all sheets, then materializes only the target sheet images", async (t) => {
  const archive = await buildRemoteRangeWorkbook();
  const dir = await mkdtemp(join(tmpdir(), "vega-xlsx-range-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;

  let token = 1;
  let served = 0;
  const cancelled: string[] = [];
  const server = createServer((req, res) => {
    const url = req.url || "/";
    if (url === "/file/big.xlsx") {
      res.writeHead(302, { Location: `/signed/big.xlsx?sig=v${token}` });
      res.end();
      return;
    }
    if (url.startsWith("/signed/big.xlsx")) {
      // The first signed URL expires as soon as the reader starts paging, forcing one refresh.
      if (url.includes("sig=v1") && served >= 2) {
        token = 2;
        res.writeHead(403);
        res.end("expired");
        return;
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ""));
      if (!m) {
        res.writeHead(200, { "Content-Length": String(archive.length), "Content-Type": "application/octet-stream" });
        res.end(Buffer.from(archive));
        return;
      }
      served++;
      const start = Number(m[1]);
      const end = Math.min(archive.length - 1, Number(m[2]));
      const slice = Buffer.from(archive).subarray(start, end + 1);
      res.writeHead(206, {
        "Content-Type": "application/octet-stream",
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${archive.length}`,
        "Content-Length": String(slice.length),
      });
      res.end(slice);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const cfg: any = {
    scenes: { lightweight: ["fixture/light"], computer: ["fixture/light"] },
    provider: {
      fixture: {
        api: "openai-completions",
        baseURL: "http://127.0.0.1:1",
        models: { light: { limit: { context: 128000, output: 4096 }, modalities: { input: ["text", "image"] } } },
      },
    },
  };
  await store.put("config", cfg);
  const session = await store.newSession({ cwd: dir, scene: "computer", model: "fixture/light" });

  // The browser knows the slow in-progress download and hands out its full URL plus session cookies.
  const inProgressItem = {
    id: "4242",
    state: "in_progress",
    url: `${origin}/file/big.xlsx`,
    finalUrl: `${origin}/file/big.xlsx`,
    bytesReceived: 64 * 1024,
    totalBytes: 96 << 20,
    startTime: new Date(Date.now() - 120_000).toISOString(),
  };
  (engine as any).chromeFor = async () => ({
    execute: async () => ({ ok: true }),
    resolveDownloadContext: async () => ({
      url: `${origin}/file/big.xlsx`,
      cookies: [],
      referer: `${origin}/docs`,
      downloadId: "4242",
      downloadItem: inProgressItem,
    }),
    cancelDownloadBestEffort: async (id: string) => { cancelled.push(id); },
  });

  const tools = await Tools.create(engine, session, cfg, new AbortController().signal, () => {});
  const model = await engine.catalog.resolve(cfg, "fixture/light");
  try {
    // 1) sheet="*" lists every sheet with a text index and defers images (no whole-file transfer).
    const listing = await tools.execute(
      { id: "dl-star", name: "browser_download", arguments: { downloadId: "4242", sheet: "*" } },
      model,
    );
    assert.equal(listing.error, undefined);
    assert.equal(listing.value.remoteRangeXlsx, true);
    assert.equal(listing.value.usedRange, true);
    assert.equal(listing.value.downloadId, "4242");
    assert.ok(listing.value.bytesFetched < archive.byteLength, `remote listing should transfer less than the whole book (${listing.value.bytesFetched}/${archive.byteLength})`);
    assert.match(listing.value.text, /历史归档/);
    assert.match(listing.value.text, /Top charts走查单/);
    assert.equal(listing.value.imageCount, 0);
    assert.match(listing.value.text, /pass sheet="Top charts走查单" to load/);

    // 2) Reading the target sheet pulls its text + high-res image and releases the slow browser stream.
    cancelled.length = 0;
    served = 0;
    token = 1;
    const target = await tools.execute(
      { id: "dl-target", name: "browser_download", arguments: { downloadId: "4242", sheet: "Top charts走查单" } },
      model,
    );
    assert.equal(target.error, undefined);
    assert.deepEqual(target.value.selectedSheets, ["Top charts走查单"]);
    assert.equal(target.value.imageCount, 1);
    assert.ok(
      target.value.bytesFetched < archive.byteLength / 2,
      `target sheet read must skip the unrelated tab's media (${target.value.bytesFetched}/${archive.byteLength})`,
    );
    const fileMatch = /\/api\/files\/[A-Za-z0-9_./%-]+\.(?:png|jpe?g|webp)/.exec(target.value.text);
    assert.ok(fileMatch, "target sheet image should be materialized as an inspectable file url");
    const imgRes = await tools.execute({ id: "dl-img", name: "read", arguments: { path: fileMatch![0] } }, model);
    assert.equal(imgRes.value.width, 120);
    assert.equal(imgRes.value.height, 60);
    assert.deepEqual(cancelled, ["4242"], "successful ranged read must release the slow Chrome download");
    assert.match(String(target.text || ""), /远程 Range 按需读取完成/);

    // 3) A plain read() of the same http(s) .xlsx also uses Range instead of the whole body.
    served = 0;
    token = 1;
    const direct = await tools.read({ path: `${origin}/file/big.xlsx`, sheet: "Top charts走查单" });
    assert.equal(direct.value.format, "xlsx");
    assert.equal(direct.value.imageCount, 1);
    // The direct read reports the same transport metadata as browser_download(sheet=...).
    assert.equal(direct.value.remoteRangeXlsx, true);
    assert.equal(direct.value.usedRange, true);
    assert.equal(direct.value.totalBytes, archive.byteLength);
    assert.ok(
      direct.value.bytesFetched < archive.byteLength / 2,
      `direct read must skip the unrelated tab's media (${direct.value.bytesFetched}/${archive.byteLength})`,
    );
    assert.match(String(direct.text || ""), /远程 Range 按需读取完成/);

    // 4) HTTP 401/403 on a protected direct link produces the actionable browser_agent hint.
    const forbidden = createServer((_req, res) => { res.writeHead(403); res.end("nope"); });
    await new Promise<void>((yes) => forbidden.listen(0, "127.0.0.1", yes));
    t.after(() => { forbidden.closeAllConnections(); forbidden.close(); });
    const forbiddenOrigin = `http://127.0.0.1:${(forbidden.address() as { port: number }).port}`;
    await assert.rejects(
      tools.read({ path: `${forbiddenOrigin}/secret.xlsx`, sheet: "1" }),
      /需要登录态或签名已失效.*browser_download\(url=\.\.\., sheet=\.\.\.\)/,
    );

    // 5) A server without Range support still parses a small workbook from the full 200 body.
    const small = await buildRemoteRangeWorkbook();
    const plain = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(small.length) });
      res.end(Buffer.from(small));
    });
    await new Promise<void>((yes) => plain.listen(0, "127.0.0.1", yes));
    t.after(() => { plain.closeAllConnections(); plain.close(); });
    const plainOrigin = `http://127.0.0.1:${(plain.address() as { port: number }).port}`;
    const degraded = await tools.read({ path: `${plainOrigin}/plain.xlsx`, sheet: "Top charts走查单" });
    assert.equal(degraded.value.format, "xlsx");
    assert.deepEqual(degraded.value.selectedSheets, ["Top charts走查单"]);
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("prompt guardrails push sheet-by-sheet remote .xlsx reading, forbid CSV for image sheets, and keep sharp originals in the loop", () => {
  // Lightweight orchestrator: an xlsx link is read on demand instead of downloaded whole.
  assert.match(EMPLOYEE_SCENE_RULES, /拿到大型 \.xlsx\/\.xlsm 工作簿直链时无需先整包下载/);
  assert.match(EMPLOYEE_SCENE_RULES, /read\(path="https:\/\/\.\.\.", sheet="目标页签名或序号"\)/);
  assert.match(EMPLOYEE_SCENE_RULES, /先传 sheet="\*" 列出全部页签与文字索引/);

  // browser_agent delegation: never ask for CSV when images matter, never accept low-res guessing.
  assert.match(EMPLOYEE_SCENE_RULES, /主控严禁要求导出 \.csv/);
  assert.match(EMPLOYEE_SCENE_RULES, /browser_download\(downloadId=\.\.\., sheet="目标页签名"\)/);
  assert.match(EMPLOYEE_SCENE_RULES, /严禁凭缩略图脑补条目开工/);
  assert.match(EMPLOYEE_SCENE_RULES, /clipboard\.htmlImages \/ clipboard\.savedImages/);

  // ui_polish_agent delegation: hand over the extracted high-res original before editing.
  assert.match(EMPLOYEE_SCENE_RULES, /派发 ui_polish_agent 时应把原图路径挂进 task\/contextRefs/);

  // browser_agent system prompt keeps its existing assertions and gains the sheet-by-sheet path.
  const browserPrompt = specialistSystemPrompt("browser_agent", {});
  assert.match(browserPrompt, /严禁改选导出 `\.csv`/);
  assert.match(browserPrompt, /必须再次调用 `browser_debug\(kind="downloads"\)` 复查/);
  assert.match(browserPrompt, /即使上游指令误写导出 CSV 也必须改导出 `\.xlsx`/);
  assert.match(browserPrompt, /browser_download\(downloadId=\.\.\., sheet="目标页签名"\)` 远程按需解析/);
  assert.match(browserPrompt, /accelerate=true/);
  assert.match(browserPrompt, /clipboard\.savedImages/);
  assert.match(browserPrompt, /严禁靠 3x 裁切低清缩略图猜测/);

  // ui_polish_agent must read the design original before touching styles.
  const polishPrompt = specialistSystemPrompt("ui_polish_agent", {});
  assert.match(polishPrompt, /先 `read` 对应高清原图核对框选位置与对照样式，严禁仅凭文字摘要猜改/);
});

test("browser_download progress guard treats different sheets, offsets and accelerate as real progress on the same downloadId", () => {
  const guard = createProgressWatchdog({ role: "browser_agent", nudgeAfter: 1, breakAfterNudge: 1 });
  const result = { value: { downloadId: "77", download: { id: "77", state: "in_progress" } } };
  // Tracked through noProgressTurns: a milestone resets it, a repeated identical call increments it.
  const observe = (args: Record<string, unknown>) => {
    guard.observe([{ name: "browser_download", arguments: args }], [result]);
    return guard.stats().noProgressTurns;
  };

  assert.equal(observe({ downloadId: "77", sheet: "*" }), 0);
  // Same downloadId, different sheet: still progress.
  assert.equal(observe({ downloadId: "77", sheet: "Top charts走查单" }), 0);
  // Paging a long sheet: still progress.
  assert.equal(observe({ downloadId: "77", sheet: "Top charts走查单", offset: 400 }), 0);
  // Accelerating the same download: still progress.
  assert.equal(observe({ downloadId: "77", accelerate: true }), 0);
  // A byte-for-byte repeat is not progress.
  assert.equal(observe({ downloadId: "77", accelerate: true }), 1);
});