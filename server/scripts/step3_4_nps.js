import fs from "fs";
import { PDFParse } from "pdf-parse";
import {
  fileSha256,
  normalizeText,
  stripAmendmentBrackets,
  buildChunk,
  saveChunks,
} from "./chunkUtils.js";

async function readRawPdf(pdfPath) {
  const parser = new PDFParse({ data: fs.readFileSync(pdfPath) });
  try {
    const result = await parser.getText();
    return result.text;
  } finally {
    await parser.destroy();
  }
}

const TIER_A_REGS = new Set([2, 4, 8]);
const TIER_B_REGS = new Set([3, 5, 32]);

function getTier(regNum, title) {
  if (TIER_A_REGS.has(regNum)) return "A";
  if (TIER_B_REGS.has(regNum) || /tier[-\s]?ii/i.test(title)) return "B";
  return "C"; // ASP empanelment (11-28), inspection, admin
}

function splitLongRegulation(regNum, title, body, maxWords = 380) {
  if (body.split(/\s+/).length <= maxWords) {
    return [{ subId: `${regNum}`, title, body }];
  }

  const parts = body.split(/\n(?=\(\d+[A-Z]?\)\s+)/);
  const subChunks = [];

  for (const p of parts) {
    const sm = p.trim().match(/^\((\d+[A-Z]?)\)\s+([\s\S]*)/);
    if (sm) {
      subChunks.push({
        subId: `${regNum}(${sm[1]})`,
        title: `${title} - Sub-reg (${sm[1]})`,
        body: p.trim(),
      });
    } else if (subChunks.length > 0) {
      subChunks[subChunks.length - 1].body += `\n${p.trim()}`;
    } else {
      subChunks.push({ subId: `${regNum}`, title, body: p.trim() });
    }
  }
  return subChunks;
}

export async function runStep3And4() {
  // --- PART A: PFRDA EXITS & WITHDRAWALS REGULATIONS (AMENDED 16 DEC 2025) ---
  const npsPdf = "./data/PFRDA_Exits_Withdrawals_2025.pdf";
  const npsHash = fileSha256(npsPdf);
  const rawNps = await readRawPdf(npsPdf);

  // Strip running PFRDA header & separate bottom footnotes BEFORE rejoining lines
  const footnotes = [];
  const withoutHeaders = rawNps.replace(
    /PENSION FUND REGULATORY AND DEVELOPMENT AUTHORITY[\s\S]*?NOTIFICATION.*?\n/gi,
    ""
  );

  const cleanedBodyPages = withoutHeaders.replace(
    /\n(\d+\s+(?:Substituted|Inserted|Omitted|Prior to its substitution)[\s\S]*?)(?=\n\d{1,2}\.\s+[A-Z]|\nSCHEDULE\s*[-–]?\s*I|$)/g,
    (_, fnBlock) => {
      footnotes.push(fnBlock.trim());
      return "\n";
    }
  );

  const fullNpsBody = normalizeText(cleanedBodyPages);
  const schedIdx = fullNpsBody.search(/\nSCHEDULE\s*[-–]?\s*I\b/i);
  const regsText = schedIdx !== -1 ? fullNpsBody.slice(0, schedIdx) : fullNpsBody;

  const chunks = [];
  const regBlocks = regsText.split(/\n(?=\d{1,2}\.\s+[A-Z])/);
  let seen28 = false;

  for (const block of regBlocks) {
    const m = block.trim().match(/^(\d{1,2})\.\s+([^\n.-]+)[.\-–\n]\s*([\s\S]*)/);
    if (!m) continue;

    const regNum = Number(m[1]);
    const regTitle = stripAmendmentBrackets(m[2].trim());
    const cleanText = stripAmendmentBrackets(`${regNum}. ${regTitle}. ${m[3].trim()}`);

    if (regNum === 28) seen28 = true;
    const isMisnumbered24 = regNum === 24 && seen28;
    const tier = getTier(regNum, regTitle);

    for (const unit of splitLongRegulation(regNum, regTitle, cleanText)) {
      const cid = isMisnumbered24
        ? "PFRDA_EXIT_REG_24_AUDIT_MISNUMBERED"
        : `PFRDA_EXIT_REG_${unit.subId.replace(/[()]/g, "_")}`.replace(/_+$/, "");

      chunks.push(
        buildChunk({
          chunkId: cid,
          docType: "PFRDA_REGULATION",
          sourceFile: npsPdf,
          sourceHash: npsHash,
          title: `PFRDA Exits Regs | Reg ${unit.subId}: ${unit.title}`,
          contextPrefix: `PFRDA Exits Regs | Reg ${unit.subId} | ${unit.title} | amended 16-12-2025`,
          body: unit.body,
          authority_rank: 1,
          retrieval_tier: tier,
          numbering_anomaly: isMisnumbered24,
          note: isMisnumbered24
            ? "Gazette prints '24' after '28' under Inspection and Audit before Reg 30."
            : null,
          refs: [4, 8].includes(regNum) ? ["PFRDA_SCHED_I_TABLE_2", "ACT2025_SEC_124"] : [],
        })
      );
    }
  }

  // Superseded Footnotes
  footnotes.forEach((fn, idx) => {
    chunks.push(
      buildChunk({
        chunkId: `PFRDA_FOOTNOTE_${idx + 1}`,
        docType: "PFRDA_HISTORY_FOOTNOTE",
        sourceFile: npsPdf,
        sourceHash: npsHash,
        title: `Superseded Pre-2025 PFRDA Footnote #${idx + 1}`,
        contextPrefix: `PFRDA Exits Regs | Superseded Historical Footnote #${idx + 1}`,
        body: normalizeText(fn),
        authority_rank: 99,
        status: "superseded",
        superseded: true,
        retrieval_tier: "EXCLUDE",
        note: "Historical pre-amendment text stripped from main regulation body.",
      })
    );
  });

  // Hand-cleaned Structured Schedule I Tables (1, 2, 3)
  chunks.push(
    buildChunk({
      chunkId: "PFRDA_SCHED_I_TABLE_1",
      docType: "PFRDA_SCHEDULE",
      sourceFile: npsPdf,
      sourceHash: npsHash,
      title: "PFRDA Schedule I - Table 1: Government Sector Exits",
      contextPrefix: "PFRDA Exits Regs | Schedule I Table 1 | Government Sector Exit | amended 16-12-2025",
      body:
        "Schedule I, Table 1 (Government Sector): (1) Normal exit at superannuation/age 60: Minimum 40% annuity purchase " +
        "and up to 60% lump sum (100% lump sum if corpus <= ₹5 lakh). (2) Premature exit: Minimum 80% annuity and up to 20% " +
        "lump sum (100% lump sum if corpus <= ₹2.5 lakh).",
      authority_rank: 1,
      retrieval_tier: "B",
      refs: ["PFRDA_EXIT_REG_3"],
      structured_data: {
        sector: "Government",
        normalExit: { maxLumpSumPct: 60, minAnnuityPct: 40, fullWithdrawalINR: 500000 },
        prematureExit: { maxLumpSumPct: 20, minAnnuityPct: 80, fullWithdrawalINR: 250000 },
      },
    }),
    buildChunk({
      chunkId: "PFRDA_SCHED_I_TABLE_2",
      docType: "PFRDA_SCHEDULE",
      sourceFile: npsPdf,
      sourceHash: npsHash,
      title: "PFRDA Schedule I - Table 2: Non-Government / All Citizen Sector Exits",
      contextPrefix: "PFRDA Exits Regs | Schedule I Table 2 | Non-Government & All Citizen Exit | amended 16-12-2025",
      body:
        "Schedule I, Table 2 (All Citizen & Corporate / Non-Government Subscribers, amended 16-12-2025): " +
        "(1) Exit at age 60 or after 15 years subscription: Up to 80% lump sum and minimum 20% annuity (100% lump sum if corpus <= ₹8 lakh). " +
        "(2) Premature exit before 15 years/age 60: Up to 20% lump sum and minimum 80% annuity (100% lump sum if corpus <= ₹5 lakh). " +
        "(3) Continuation allowed up to age 85; up to 4 partial withdrawals permitted with prescribed intervals.",
      authority_rank: 1,
      retrieval_tier: "A",
      refs: ["PFRDA_EXIT_REG_4", "PFRDA_EXIT_REG_8", "ACT2025_SEC_124"],
      structured_data: {
        sector: "Non-Government / All Citizen",
        normalExit: { maxLumpSumPct: 80, minAnnuityPct: 20, fullWithdrawalINR: 800000, maxAge: 85, maxPartialWithdrawals: 4 },
        prematureExit: { maxLumpSumPct: 20, minAnnuityPct: 80, fullWithdrawalINR: 500000 },
      },
    }),
    buildChunk({
      chunkId: "PFRDA_SCHED_I_TABLE_3",
      docType: "PFRDA_SCHEDULE",
      sourceFile: npsPdf,
      sourceHash: npsHash,
      title: "PFRDA Schedule I - Table 3: NPS-Lite & Swavalamban Exits",
      contextPrefix: "PFRDA Exits Regs | Schedule I Table 3 | NPS-Lite & Swavalamban Exit | amended 16-12-2025",
      body:
        "Schedule I, Table 3 (NPS-Lite & Swavalamban): At age 60, minimum 40% annuity purchase and up to 60% lump sum; " +
        "100% lump sum withdrawal allowed if accumulated pension wealth does not exceed ₹2 lakh.",
      authority_rank: 1,
      retrieval_tier: "B",
      refs: ["PFRDA_EXIT_REG_5"],
      structured_data: {
        sector: "NPS-Lite / Swavalamban",
        normalExit: { maxLumpSumPct: 60, minAnnuityPct: 40, fullWithdrawalINR: 200000 },
      },
    })
  );

  // --- PART B: NPS ALL CITIZEN FAQ (PROCESSED LAST WITH CONFLICT TAGGING) ---
  const faqPdf = "./data/NPS_All_Citizen_FAQ.pdf";
  const faqHash = fileSha256(faqPdf);
  const faqText = normalizeText(await readRawPdf(faqPdf));

  const sec5Idx = faqText.search(/\n(?:SECTION\s*[-–]?\s*V|V\.)\s+Tax\s+Benefits/i);
  const qaText = sec5Idx !== -1 ? faqText.slice(0, sec5Idx) : faqText;
  const taxText = sec5Idx !== -1 ? faqText.slice(sec5Idx).trim() : "";

  const conflictRegexes = [
    /60\s*%[\s\S]*40\s*%/i,
    /three\s*\(?3\)?\s*partial\s*withdrawals/i,
    /maximum\s*of\s*3\s*times/i,
    /up\s*to\s*(?:the\s*)?age\s*of\s*75/i,
    /75\s*years/i,
  ];
  const volatileQs = new Set([8, 29]);

  for (const block of qaText.split(/\n(?=Q\.?\s*\d{1,2}[.:)\s])/i)) {
    const m = block.trim().match(/^Q\.?\s*(\d{1,2})[.:)\s]+([^\n?]+\??)\s*([\s\S]*)/i);
    if (!m) continue;

    const qNum = Number(m[1]);
    const question = m[2].trim();
    const fullQa = `Q${qNum}. ${question}\n${m[3].trim()}`;
    const isSuperseded = conflictRegexes.some((rx) => rx.test(fullQa));
    const isVolatile = volatileQs.has(qNum);

    chunks.push(
      buildChunk({
        chunkId: `NPS_FAQ_Q${qNum}`,
        docType: "NPS_FAQ",
        sourceFile: faqPdf,
        sourceHash: faqHash,
        title: `NPS All Citizen FAQ - Q${qNum}: ${question.slice(0, 80)}`,
        contextPrefix: `NPS All Citizen FAQ | Q${qNum} | Secondary Guidance`,
        body: fullQa,
        authority_rank: 5,
        status: isSuperseded ? "superseded" : "current",
        superseded: isSuperseded,
        volatile: isVolatile,
        retrieval_tier: isSuperseded ? "EXCLUDE" : isVolatile ? "C" : "B",
        note: isSuperseded
          ? "Conflicts with 16-12-2025 PFRDA Exits Regulations (80/20 split, 4 partial withdrawals, age 85)."
          : isVolatile
          ? "Volatile operational/fee detail; excluded from recommendations."
          : null,
        refs: ["PFRDA_EXIT_REG_4", "PFRDA_EXIT_REG_8", "PFRDA_SCHED_I_TABLE_2"],
      })
    );
  }

  if (taxText) {
    chunks.push(
      buildChunk({
        chunkId: "NPS_FAQ_SEC_V_TAX_1961",
        docType: "NPS_FAQ",
        sourceFile: faqPdf,
        sourceHash: faqHash,
        title: "NPS FAQ Section V - Tax Benefits (1961 Act Numbering)",
        contextPrefix: "NPS All Citizen FAQ | Section V | Legacy 1961 Act Tax Rules",
        body: taxText,
        authority_rank: 5,
        status: "superseded_numbering",
        superseded: true,
        retrieval_tier: "EXCLUDE",
        law: "1961",
        note: "Uses 1961 Act numbering (80CCD(1), 80CCE). Excluded from Tax Year 2026-27.",
        refs: ["ACT2025_SEC_124"],
      })
    );
  }

  saveChunks(chunks, "./output/step3_4_nps.json");
}