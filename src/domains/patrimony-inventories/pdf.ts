import PDFDocument from "pdfkit";
import path from "node:path";
import {
  type InventorySnapshot, type InventoryVersion, formatInventoryAmount, formatInventoryDate, inventoryEstablishedOn,
  inventoryMeasureLabel, inventorySections, inventoryStates, inventoryUsesArticle503, isInventoryValueAdjusted,
} from "./model";

const regular = "Noto";
const bold = "NotoBold";
const left = 42;
const width = 511;
const bottom = 785;
const ink = "#214660";
const muted = "#475569";
const border = "#CBD5E1";
const fontRoot = path.join(process.cwd(),"node_modules","@expo-google-fonts","noto-sans");

function money(cents: number) {
  return formatInventoryAmount(cents).replace(/[\u00a0\u202f]/g," ");
}

export async function renderInventoryPdf(version: InventoryVersion): Promise<Buffer> {
  const snapshot = version.snapshot as unknown as InventorySnapshot;
  const revised = snapshot.pdfLayout === 2;
  const official = inventoryUsesArticle503(snapshot.measure.type);
  const title = `Inventaire patrimonial - Version ${version.version_number}`;
  const created = new Date(version.validated_at);
  const doc = new PDFDocument({
    size: "A4", margin: left, bufferPages: true,
    info: { Title: title, Creator: "PatriGest", CreationDate: created, ModDate: created },
  });
  const result = new Promise<Buffer>((resolve,reject) => {
    const chunks: Buffer[] = [];
    doc.on("data",(chunk:Buffer)=>chunks.push(chunk));
    doc.once("error",reject);
    doc.once("end",()=>resolve(Buffer.concat(chunks)));
  });
  doc.registerFont(regular,path.join(fontRoot,"400Regular","NotoSans_400Regular.ttf"));
  doc.registerFont(bold,path.join(fontRoot,"700Bold","NotoSans_700Bold.ttf"));
  const header = () => {
    doc.font(bold).fontSize(9).fillColor(ink).text("PatriGest   /   INVENTAIRE PATRIMONIAL",left,27,{width,lineBreak:false});
    doc.moveTo(left,44).lineTo(left+width,44).strokeColor(border).stroke();
    doc.y=57;
  };
  doc.on("pageAdded",header);
  header();
  const ensure = (height:number) => { if (doc.y+height>bottom) doc.addPage(); };
  const paragraph = (text:string) => {
    doc.font(regular).fontSize(9);
    ensure(Math.min(650,doc.heightOfString(text,{width})+12));
    doc.fillColor(muted).text(text,left,doc.y,{width});
    doc.y+=6;
  };
  const section = (label:string) => {
    ensure(62);
    const y=doc.y+5;
    doc.roundedRect(left,y,width,23,4).fill("#E7F1EF");
    doc.fillColor(ink).font(bold).fontSize(11).text(label,left+8,y+5,{width:width-16});
    doc.y=y+30;
  };
  const tableRow = (values: [string,string], headings=false) => {
    const size = headings ? 8 : 9;
    const labelWidth = 369;
    doc.font(headings?bold:regular).fontSize(size);
    const height = Math.max(19,doc.heightOfString(values[0],{width:labelWidth-12})+9,
      doc.heightOfString(values[1],{width:width-labelWidth-12})+9);
    const y=doc.y;
    if (headings) doc.rect(left,y,width,height).fill("#F1F5F9");
    doc.fillColor(ink).text(values[0],left+6,y+4,{width:labelWidth-12});
    doc.font(bold).text(values[1],left+labelWidth+6,y+4,{width:width-labelWidth-12,align:"right"});
    doc.moveTo(left,y+height).lineTo(left+width,y+height).strokeColor(border).stroke();
    doc.y=y+height;
  };

  doc.font(bold).fontSize(21).fillColor(ink).text(title,left,doc.y,{width});
  doc.moveDown(0.35);
  paragraph(`${revised ? "Personne protégée : " : ""}${snapshot.person}${snapshot.birthDate ? ` · Né(e) le ${formatInventoryDate(snapshot.birthDate)}` : ""}`);
  paragraph(`Date de référence : ${formatInventoryDate(snapshot.referenceDate)}    |    Établi le ${inventoryEstablishedOn(version.validated_at)}`);
  paragraph(`Mesure : ${inventoryMeasureLabel(snapshot.measure.type)}${snapshot.measure.reference ? ` · ${revised ? "Référence " : "RG "}${snapshot.measure.reference}` : ""}${snapshot.measure.court ? ` · ${snapshot.measure.court}` : ""}${snapshot.measure.decision ? ` · Décision du ${formatInventoryDate(snapshot.measure.decision)}` : ""}`);
  paragraph(`Titulaire : ${snapshot.holder}    |    Validation interne : ${snapshot.author}`);
  if (snapshot.reserve) {
    section("Inventaire établi avec réserves");
    paragraph(snapshot.reserve);
    paragraph("Validation interne. La signature et les formalités applicables restent distinctes.");
  }
  if (revised && !snapshot.reserve) paragraph("Inventaire validé dans PatriGest. Emplacements de signature à compléter selon la mesure.");
  if (snapshot.correctionReason) paragraph(`Motif de rectification : ${snapshot.correctionReason}`);

  for (const { id, label } of inventorySections) {
    section(label);
    const headings = () => tableRow(["Élément du patrimoine","Valeur retenue"],true);
    headings();
    for (const line of snapshot.lines.filter((entry) => entry.section === id)) {
      const covered = line.source_key.startsWith("coverage:");
      const adjusted = revised && isInventoryValueAdjusted(line);
      const name = covered ? (line.value_state === "absent" ? "Absence déclarée" : "Présence à confirmer") : `${line.designation}${adjusted ? " · Valeur corrigée" : ""}`;
      const value = covered ? "" : line.amount === null ? inventoryStates[line.value_state] : money(Math.round(line.amount*100));
      const details = covered ? "" : [
        line.valued_on && `Valeur retenue au ${formatInventoryDate(line.valued_on)}`,
        `${adjusted ? "Source patrimoniale" : "Source"} : ${line.provenance}${line.source_amount !== null ? ` · ${money(Math.round(line.source_amount*100))}` : ""}${line.source_valued_on ? ` au ${formatInventoryDate(line.source_valued_on)}` : ""}`,
        line.right_nature,
        line.share_percent !== null && `Quote-part : ${line.share_percent} %`,
        line.note && `Observation : ${line.note}`,
      ].filter(Boolean).join("  |  ");
      doc.font(regular).fontSize(9);
      const detailsHeight = details ? doc.heightOfString(details,{width})+12 : 0;
      if (doc.y+doc.heightOfString(name,{width:357})+28+detailsHeight>bottom) {
        doc.addPage(); section(`${label} - suite`); headings();
      }
      tableRow([name,value]);
      if (details) paragraph(details);
    }
  }

  const totals = [
    ["Actifs connus",snapshot.totals.assets],["Dettes connues",snapshot.totals.debts],["Patrimoine net connu",snapshot.totals.net],
  ] as const;
  if (revised) {
    doc.font(regular).fontSize(9);
    const height = totals.reduce((sum,[label,cents]) => sum + Math.max(23,
      doc.heightOfString(label,{width:357})+9,doc.heightOfString(money(cents),{width:130})+9),30);
    ensure(height);
  }
  section(snapshot.totals.partial ? "Totaux partiels des valeurs connues" : "Totaux patrimoniaux");
  for (const [label, cents] of totals) {
    ensure(23); tableRow([label,money(cents)]);
  }
  if (snapshot.reserve && snapshot.issues.length) {
    section("Points réservés");
    for (const issue of snapshot.issues) {
      const item = snapshot.lines.find((line)=>line.id===issue.lineId);
      paragraph(`${item && !item.source_key.startsWith("coverage:") ? item.designation + " — " : ""}${issue.label}`);
    }
  }
  if (snapshot.documents.length) {
    section("Justificatifs associés");
    for (const evidence of snapshot.documents) {
      const line = snapshot.lines.find((item)=>item.id===evidence.lineId);
      paragraph(`${line?.designation ?? "Pièce"} · ${evidence.name} · version ${evidence.version}`);
    }
  }

  const formal = snapshot.formalities;
  if (inventoryUsesArticle503(snapshot.measure.type) || formal.prescriptions) {
    section("Formalités applicables");
    if (official) {
      paragraph("Articles 503 du Code civil et 1253 du CPC. Signatures des personnes présentes. Budget prévisionnel à joindre.");
      if (revised) {
        if (snapshot.measure.type === "reinforced_curatorship") paragraph("Ces formalités s’appliquent par renvoi de l’article 472 du Code civil.");
        paragraph(formal.budget==="prepared"
          ? "Budget prévisionnel déclaré préparé pour être joint. Le présent PDF ne contient pas le budget."
          : "Préparation du budget prévisionnel à vérifier. Le présent PDF ne contient pas le budget.");
      } else if (formal.budget==="prepared") paragraph("Budget déclaré préparé pour être joint.");
    }
    if (formal.prescriptions) paragraph(formal.prescriptions);
  }
  ensure(112);
  section(revised && !official ? "Signatures selon la décision ou le mandat" : "Signatures des personnes présentes");
  const signers = [
    `Titulaire · ${snapshot.holder}`,
    (!revised || official) && formal.protectedAttendance==="present" && `Personne protégée · ${snapshot.person}`,
    (!revised || official) && formal.officer && `Officier public ou ministériel · ${formal.officer}`,
    (!revised || official) && formal.witness1 && `Témoin · ${formal.witness1}`,
    (!revised || official) && formal.witness2 && `Témoin · ${formal.witness2}`,
    (!revised || official) && formal.counsel && `Avocat · ${formal.counsel}`,
    (!revised || official) && formal.deputy && `Subrogé · ${formal.deputy}`,
    formal.otherAttendees,
  ].filter((entry): entry is string => !!entry);
  for (const signer of signers) {
    ensure(76);
    const y=doc.y;
    doc.roundedRect(left,y,width,69,4).strokeColor(border).stroke();
    doc.font(bold).fontSize(9).fillColor(ink).text(signer,left+8,y+7,{width:width-16,height:26,ellipsis:true});
    doc.y=y+77;
  }

  const pages=doc.bufferedPageRange();
  for(let index=pages.start;index<pages.start+pages.count;index++) {
    doc.switchToPage(index);
    const margin = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font(regular).fontSize(8).fillColor(muted).text(`Version ${version.version_number}   ·   ${index+1} / ${pages.count}`,left,804,{width,align:"right",lineBreak:false});
    doc.page.margins.bottom = margin;
  }
  doc.end();
  return result;
}
