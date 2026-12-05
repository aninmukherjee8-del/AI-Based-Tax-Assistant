import fs from "fs";
import { PDFParse } from "pdf-parse";
import { fileSha256, normalizeText, buildChunk, saveChunks } from "./chunkUtils.js";

async function extractPdfText(pdfPath) {
  const buffer = fs.readFileSync(pdfPath);
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getText();
    return normalizeText(result.text);
  } finally {
    await parser.destroy();
  }
}

export async function parseNumberedScheme(
  pdfPath,
  schemeCode,
  schemeLabel,
  { authority_rank = 2, extraRules = {} } = {}
) {
  const sourceHash = fileSha256(pdfPath);
  const text = await extractPdfText(pdfPath);

  // 1. Separate trailing Forms (SSA) or trailing Tables / Schedules (NSC, NSTD)
  let mainText = text;
  let formsText = "";
  let tablesText = "";

  const formSplit = text.search(/\nFORM\s*[-–]?\s*1\b/i);
  const tableSplit = text.search(/\n(?:TABLE|SCHEDULE)\s*[-–]?\s*(?:1|I)\b/i);

  if (formSplit !== -1) {
    mainText = text.slice(0, formSplit);
    formsText = text.slice(formSplit);
  } else if (tableSplit !== -1) {
    mainText = text.slice(0, tableSplit);
    tablesText = text.slice(tableSplit);
  }

  // 2. Parse numbered paragraphs (merging any duplicate inner numbered clauses)
  const paraBlocks = mainText.split(/\n(?=\d{1,2}\.\s+[A-Z])/);
  const paraMap = new Map();

  for (const block of paraBlocks) {
    const m = block.trim().match(/^(\d{1,2})\.\s+([^\n.]+)[.\n]\s*([\s\S]*)/);
    if (!m) continue;

    const pNum = Number(m[1]);
    const pTitle = m[2].trim();
    const pBody = `${pNum}. ${pTitle}. ${m[3].trim()}`;
    const override = extraRules[pNum] || {};

    if (paraMap.has(pNum)) {
      const existing = paraMap.get(pNum);
      existing.text += `\n${pBody}`;
      existing.approxTokens = Math.round(existing.text.split(/\s+/).length * 1.33);
      continue;
    }

    paraMap.set(
      pNum,
      buildChunk({
        chunkId: `${schemeCode}_PARA_${pNum}`,
        docType: "SMALL_SAVINGS_SCHEME",
        sourceFile: pdfPath,
        sourceHash,
        title: `${schemeLabel} - Para ${pNum}: ${pTitle}`,
        contextPrefix: `${schemeLabel} | Para ${pNum} | ${pTitle}`,
        body: pBody,
        authority_rank,
        retrieval_tier: "A",
        refs: ["ACT2025_SEC_123", "ACT2025_SCHED_XV"],
        ...override,
      })
    );
  }

  const chunks = Array.from(paraMap.values());

  // 3. Parse Forms 1..4 (SSA Scheme 2019) as docType: "form"
  if (formsText) {
    const formBlocks = formsText.split(/\n(?=FORM\s*[-–]?\s*\d+\b)/i);
    for (const fb of formBlocks) {
      const fm = fb.trim().match(/^FORM\s*[-–]?\s*(\d+)\b[^\n]*\n([\s\S]*)/i);
      if (!fm) continue;

      const fNum = fm[1];
      chunks.push(
        buildChunk({
          chunkId: `${schemeCode}_FORM_${fNum}`,
          docType: "form",
          sourceFile: pdfPath,
          sourceHash,
          title: `${schemeLabel} - Form ${fNum}`,
          contextPrefix: `${schemeLabel} | Form ${fNum} | Application & Operations`,
          body: fb.trim(),
          authority_rank,
          retrieval_tier: "B",
          contains_rate: false,
          refs: [`${schemeCode}_PARA_3`, `${schemeCode}_PARA_7`],
        })
      );
    }
  }

  // 4. Parse Rate, Maturity Value & Extension Tables (NSC VIII Issue & NSTD 2019)
  if (tablesText) {
    const tableBlocks = tablesText.split(/\n(?=(?:TABLE|SCHEDULE)\s*[-–]?\s*(?:\d+|[IVX]+)\b)/i);
    tableBlocks.forEach((tb, idx) => {
      const tm = tb.trim().match(/^(?:TABLE|SCHEDULE)\s*[-–]?\s*(\d+|[IVX]+)\b([^\n]*)\n([\s\S]*)/i);
      const tId = tm ? tm[1].toUpperCase() : String(idx + 1);
      const tSub = tm && tm[2].trim() ? ` - ${tm[2].trim()}` : "";
      const isExtensionTable = /extension/i.test(tb);

      chunks.push(
        buildChunk({
          chunkId: `${schemeCode}_TABLE_${tId}`,
          docType: "SMALL_SAVINGS_TABLE",
          sourceFile: pdfPath,
          sourceHash,
          title: `${schemeLabel} - Table ${tId}${tSub}`,
          contextPrefix: `${schemeLabel} | Table ${tId}${tSub} | ${isExtensionTable ? "Extension Rules" : "Historical Rate & Maturity Values"}`,
          body: tb.trim(),
          authority_rank,
          retrieval_tier: isExtensionTable ? "A" : "B",
          contains_rate: !isExtensionTable,
          refs: ["ACT2025_SEC_123", "ACT2025_SCHED_XV"],
        })
      );
    });
  }

  return chunks;
}

export async function runStep1And2() {
  const seenHashes = new Set();
  const allChunks = [];

  const schemes = [
    ["./data/PPF_Scheme_2019.pdf", "PPF2019", "PPF Scheme 2019 (with 2020 Amendment)", {}],
    ["./data/SSA_Scheme_2019_English.pdf", "SSA2019", "Sukanya Samriddhi Account Scheme 2019", {}],
    [
      "./data/NSC_VIII_Issue_2019.pdf",
      "NSC2019",
      "National Savings Certificates (VIII Issue) Scheme 2019",
      {
        9: {
          numbering_anomaly: true,
          note: "Gazette prints sub-paragraphs (2)-(4) restarting after 9(6); preserved verbatim.",
        },
      },
    ],
    ["./data/NSTD_2019.pdf", "NSTD2019", "National Savings Time Deposit Scheme 2019", {}],
    [
      "./data/SCSS_2019.pdf",
      "SCSS2019",
      "Senior Citizens' Savings Scheme 2019",
      {
        3: {
          status: "superseded",
          superseded: true,
          note: "Original ₹15 lakh cap superseded by G.S.R. 240(E) dated 31-03-2023 (raised to ₹30 lakh).",
        },
        4: {
          status: "superseded",
          superseded: true,
          note: "Original ₹15 lakh cap superseded by G.S.R. 240(E) dated 31-03-2023 (raised to ₹30 lakh).",
        },
      },
    ],
  ];

  // NOTE: sukanyasamriddhi.pdf (Jan 2022 PIB factsheet) is intentionally excluded.
  for (const [pdfPath, code, label, extraRules] of schemes) {
    const hash = fileSha256(pdfPath);
    if (seenHashes.has(hash)) {
      console.log(`Skipping duplicate file: ${pdfPath}`);
      continue;
    }
    seenHashes.add(hash);
    const parsed = await parseNumberedScheme(pdfPath, code, label, { extraRules });
    allChunks.push(...parsed);
  }

  // 2023 Gazette Amendments (resolving ₹15L -> ₹30L SCSS limit & 2023 lock-in/extension changes)
  const amendments = [
    buildChunk({
      chunkId: "SCSS2023_GSR240E_PARA3_4",
      docType: "SMALL_SAVINGS_AMENDMENT",
      sourceFile: "G.S.R. 240(E) / DoP SB Order 06/2023 (31-03-2023)",
      sourceHash: "GSR_240E_2023_03_31",
      title: "SCSS (Amendment) Scheme 2023 - Deposit Limit Raised to ₹30 Lakh",
      contextPrefix: "SCSS 2019 | Amendment G.S.R. 240(E) (31-03-2023) | Deposit Limit ₹30 Lakh",
      body:
        "Under the Senior Citizens' Savings (Amendment) Scheme, 2023 (G.S.R. 240(E), effective 31 March 2023), " +
        "in Paragraph 3(7) and Paragraph 4(1) of the Senior Citizens' Savings Scheme, 2019, the maximum deposit " +
        "limit of 'fifteen lakh' rupees is substituted with 'thirty lakh' rupees (₹30,00,000).",
      authority_rank: 1,
      amends: "SCSS2019_PARA_4",
      refs: ["SCSS2019_PARA_3", "SCSS2019_PARA_4", "ACT2025_SEC_123", "ACT2025_SCHED_XV"],
      structured_data: { maxDepositINR: 3000000, minDepositINR: 1000, effectiveDate: "2023-04-01" },
    }),
    buildChunk({
      chunkId: "SCSS2023_GSR829E_EXTENSION_SPOUSE",
      docType: "SMALL_SAVINGS_AMENDMENT",
      sourceFile: "G.S.R. 829(E) / DoP SB Order 22/2023 (07-11-2023)",
      sourceHash: "GSR_829E_2023_11_07",
      title: "SCSS (Fourth Amendment) Scheme 2023 - Unlimited 3-Year Extensions & 3-Month Window",
      contextPrefix: "SCSS 2019 | Amendment G.S.R. 829(E) (07-11-2023) | Extension & Eligibility",
      body:
        "Under G.S.R. 829(E) dated 7 November 2023: (1) Retirement benefits may be invested within 3 months of receipt; " +
        "(2) Spouse of a deceased government employee (aged 50+ with 5 years service who died in harness) is eligible to open SCSS; " +
        "(3) Account extension in 3-year blocks is permitted unlimited times at the prevailing scheme rate on the maturity/extension date.",
      authority_rank: 1,
      amends: "SCSS2019_PARA_7",
      refs: ["SCSS2019_PARA_3", "SCSS2019_PARA_6", "SCSS2019_PARA_7"],
    }),
    buildChunk({
      chunkId: "NSTD2023_GSR830E_PARA7",
      docType: "SMALL_SAVINGS_AMENDMENT",
      sourceFile: "G.S.R. 830(E) / DoP SB Order 22/2023 (07-11-2023)",
      sourceHash: "GSR_830E_2023_11_07",
      title: "NSTD (Fourth Amendment) Scheme 2023 - 5-Year Time Deposit 4-Year Lock-In",
      contextPrefix: "NSTD 2019 | Amendment G.S.R. 830(E) (07-11-2023) | 5-Year TD Premature Closure",
      body:
        "Under G.S.R. 830(E) dated 7 November 2023, a 5-year National Savings Time Deposit account cannot be prematurely " +
        "closed before completing 4 years from the date of deposit. If closed after 4 years, interest is payable at the 3-year TD rate.",
      authority_rank: 1,
      amends: "NSTD2019_PARA_7",
      refs: ["NSTD2019_PARA_7", "ACT2025_SEC_123", "ACT2025_SCHED_XV"],
    }),
    buildChunk({
      chunkId: "PPF2023_GSR831E_PARA13",
      docType: "SMALL_SAVINGS_AMENDMENT",
      sourceFile: "G.S.R. 831(E) / DoP SB Order 22/2023 (07-11-2023)",
      sourceHash: "GSR_831E_2023_11_07",
      title: "PPF (Amendment) Scheme 2023 - Premature Closure Interest Rule",
      contextPrefix: "PPF 2019 | Amendment G.S.R. 831(E) (07-11-2023) | Premature Closure Penalty",
      body:
        "Under G.S.R. 831(E) dated 7 November 2023, upon premature closure of a PPF account under Paragraph 13, interest is " +
        "allowed at a rate 1% lower than the rate credited to the account from time to time since opening (or current 5-year extension).",
      authority_rank: 1,
      amends: "PPF2019_PARA_13",
      refs: ["PPF2019_PARA_13"],
    }),
  ];

  saveChunks([...allChunks, ...amendments], "./output/step1_2_schemes.json");
}