import crypto from "crypto";
import fs from "fs";
import path from "path";

export function fileSha256(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function normalizeText(raw) {
  let text = raw
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u00a0/g, " ");

  const cleanedLines = [];
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) {
      cleanedLines.push("");
      continue;
    }
    // Strip Gazette headers, page markers, and garbled transliterations
    if (
      /^(THE GAZETTE OF INDIA|EXTRAORDINARY|PART II|\[PART II|Hkkx\s+II|jkti=|MINISTRY OF FINANCE|\(Department of Economic Affairs\)|NOTIFICATION$)/i.test(s) ||
      /^(Page\s+\d+\s+of\s+\d+|\d+)$/i.test(s)
    ) {
      continue;
    }
    // Drop Devanagari lines (including SSA trailing Hindi bleed G.S.R. 915(अ))
    if (/[\u0900-\u097F]/.test(s) || s.includes("915(अ)")) {
      continue;
    }
    cleanedLines.push(s);
  }

  text = cleanedLines.join("\n");

  // Rejoin hyphenated/broken sentences across page breaks
  text = text.replace(/-\n([a-z])/g, "$1");
  text = text.replace(/([a-z,;])\n+([a-z(])/g, "$1 $2");
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
}

export function stripAmendmentBrackets(text) {
  return text
    .replace(/\b\d+\[\*{3}\]/g, "")
    .replace(/\b\d+\[(.*?)\]/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function hasHistoricalRate(text) {
  return /\b\d+(\.\d+)?\s*(per\s*cent|%)\b/i.test(text);
}

export function buildChunk({
  chunkId,
  docType,
  sourceFile,
  sourceHash,
  title,
  contextPrefix,
  body,
  authority_rank,
  status = "current",
  superseded = false,
  volatile = false,
  contains_rate = null,
  retrieval_tier = "A",
  amends = null,
  numbering_anomaly = false,
  law = "2025_2026_ECOSYSTEM",
  refs = [],
  structured_data = null,
  note = null,
}) {
  const cleanBody = body.trim();
  const rateFlag = contains_rate !== null ? contains_rate : hasHistoricalRate(cleanBody);
  const fullText = `[${contextPrefix}]\n${cleanBody}`;

  return {
    chunkId,
    docType,
    sourceFile,
    sourceHash,
    title,
    text: fullText,
    authority_rank,
    status,
    superseded,
    volatile,
    contains_rate: rateFlag,
    retrieval_tier,
    amends,
    numbering_anomaly,
    law,
    refs,
    structured_data,
    note,
    approxTokens: Math.round(fullText.split(/\s+/).length * 1.33),
  };
}

export function saveChunks(chunks, outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(chunks, null, 2), "utf-8");
  console.log(`Saved ${chunks.length} chunks -> ${outPath}`);
}