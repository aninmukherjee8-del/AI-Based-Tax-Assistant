import fs from "fs/promises";
import path from "path";
import { parsePDF } from "../services/initialPdfParsing.js";

const PDF_INPUT_PATH = "./uploads/rule.pdf";
const TXT_OUTPUT_PATH = "./uploads/rule-extracted.txt";
const OUT_DIR = "./output";
const MAX_TOKENS = 1000;
const STRIP_AMENDMENT_NOTES = true;

const DOC_PROFILES = {
  act: {
    docType: "ACT_2025",
    idPrefix: "ACT2025_SEC",
    filePrefix: "act2025_chunks",
    unitLabel: "Section",
    unitField: "section",
  },
  rules: {
    docType: "RULES_2026",
    idPrefix: "RULE2026_RULE",
    filePrefix: "rules2026_chunks",
    unitLabel: "Rule",
    unitField: "rule",
  },
};

function parseArgs(argv) {
  const args = argv.slice(2);
  let batch = null;
  let docKey = "act";

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--batch" || args[i] === "-b") {
      batch = args[++i];
    } else if (args[i] === "--type" || args[i] === "-t") {
      docKey = (args[++i] || "act").toLowerCase();
    } else if (!batch && /^\d+$/.test(args[i])) {
      batch = args[i];
    } else if (["act", "rules"].includes(args[i].toLowerCase())) {
      docKey = args[i].toLowerCase();
    }
  }

  if (!batch || !/^\d+$/.test(batch)) {
    throw new Error(
      'Usage: node scripts/runPipeline.js <batchNumber> [act|rules]\nExample: node scripts/runPipeline.js 1 act'
    );
  }

  if (!DOC_PROFILES[docKey]) {
    throw new Error(`Unknown doc type "${docKey}". Use "act" or "rules".`);
  }

  return { batchNum: Number(batch), docKey };
}

const estimateTokens = (text) => Math.ceil(text.trim().split(/\s+/).length * 1.33);

function normalizeParenChain(rawChain = "") {
  const parts = [...rawChain.matchAll(/\(([^()]+)\)/g)].map((m) =>
    m[1].trim().replace(/\s+/g, "_")
  );
  return parts.length ? `_${parts.join("_")}` : "";
}

/**
 * Extracts references to sections, chapters (including branches like II-B / XIX-C),
 * and explicit clauses / sub-clauses from statutory text.
 */
function extractAllRefs(text) {
  const refs = new Set();

  // 1. Sections: e.g., "section 6(13)", "section 21(4)", "sections 17 and 18"
  for (const m of text.matchAll(/\bsections?\s+(\d+[A-Z]*)((?:\s*\([^()]+\))*)/gi)) {
    const secNum = m[1].toUpperCase();
    const chain = normalizeParenChain(m[2]);
    refs.add(`ACT2025_SEC_${secNum}${chain}`);
  }

  // 2. Chapters: e.g., "Chapter XIX-C", "Chapter II-B"
  for (const m of text.matchAll(/\bchapters?\s+([IVXLCDM]+(?:-[A-Z0-9]+)?|\d+[A-Z0-9-]*)\b/gi)) {
    refs.add(`ACT2025_CHAP_${m[1].toUpperCase()}`);
  }

  // 3. Explicit clauses / sub-clauses: e.g., "clause (22)(iii)(A)", "sub-clause (b)(ii)"
  for (const m of text.matchAll(
    /\b(?:sub-?)?clauses?\s*\(?([A-Za-z0-9]+)\)?((?:\s*\([^()]+\))*)/gi
  )) {
    const base = m[1].trim().replace(/\s+/g, "_");
    const chain = normalizeParenChain(m[2]);
    refs.add(`ACT2025_CLAUSE_${base}${chain}`);
  }

  return [...refs];
}

function extractChapterNumber(chapterHeaderLine) {
  const match = chapterHeaderLine.match(/^(?:CHAPTER|PART)\s+([IVXLCDM0-9-]+)/i);
  return match ? match[1].toUpperCase() : chapterHeaderLine.trim();
}

function cleanStatutoryText(rawText, { stripAmendments = STRIP_AMENDMENT_NOTES } = {}) {
  const noisePatterns = [
    /^--\s*\d+\s+of\s+\d+\s*--$/i,
    /^Downloaded\/Printed on\b.*$/i,
    /^Page\s+\d+\s+of\s+\d+$/i,
    /^Income Tax Department$/i,
    /^Ministry of Finance, Government of India$/i,
    /^INCOME-TAX (ACT|RULES),\s*\d{4}$/i,
    /^THE GAZETTE OF INDIA\b.*$/i,
    /^\[\d+\s+OF\s+\d+\]\*?$/i,
    /^\[AS AMENDED BY FINANCE ACT,?\s*\d{4}\]$/i,
    /^An Act to consolidate and amend\b.*$/i,
    /^BE it enacted by Parliament\b.*$/i,
    /^\*Assented by the President of India\b.*$/i,
    /^सत्यमेव जयते/,
    /^कोष\s*म[ूल]ो\s*दण्ड/,
  ];

  const amendmentPattern = /^\d+[a-z]?\.\s+(Sub\.|Omtt\.|Ins\.)\b/i;

  return rawText
    .split(/\r?\n/)
    .map((line) => line.replace(/\t+/g, " ").trim())
    .filter((line) => {
      if (!line) return false;
      if (noisePatterns.some((rx) => rx.test(line))) return false;
      if (stripAmendments && amendmentPattern.test(line)) return false;
      return true;
    })
    .join("\n");
}

/**
 * Splits Section 2 ("Definitions") cleanly into numbered clauses `(1)`, `(2)`, ...
 * without creating a standalone `part_1` chunk or swallowing subsequent clauses.
 */
function splitDefinitionsClauses(body) {
  const lines = body.split("\n");
  let introLine = "";
  const clauses = [];
  let current = null;

  for (const line of lines) {
    // Capture opening line like `2. In this Act, unless the context otherwise requires,—`
    if (!current && /^2\.\s+In this Act\b/i.test(line)) {
      introLine = line;
      continue;
    }

    // Top-level definition clause starts with `(1) "term"`, `(5) "agricultural income"`, etc.
    const clauseStart = line.match(/^\((\d+)\)\s+[“"]([^”"]+)[”"]/);
    if (clauseStart) {
      if (current) clauses.push(current);
      current = {
        num: clauseStart[1],
        definedTerm: clauseStart[2],
        lines: [line],
      };
      continue;
    }

    if (current) {
      current.lines.push(line);
    } else if (line) {
      introLine = introLine ? `${introLine}\n${line}` : line;
    }
  }

  if (current) clauses.push(current);

  // Prepend intro line to the first clause so context isn't lost or isolated
  if (introLine && clauses.length > 0) {
    clauses[0].lines.unshift(introLine);
  }

  return clauses.map((c) => ({
    unitNum: c.num,
    definedTerm: c.definedTerm,
    text: c.lines.join("\n").trim(),
  }));
}

function chunkStatutoryText(cleanedText, profile, maxTokens = MAX_TOKENS) {
  const lines = cleanedText.split("\n");
  let currentChapter = profile.docType === "ACT_2025" ? "I" : "GENERAL";

  const units = [];
  let currentUnit = null;
  let candidateTitle = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nextLine = lines[i + 1] || "";

    // Chapter / Part header detection -> store only chapter number/identifier
    if (/^(CHAPTER|PART)\s+[IVXLCDM0-9-]+/i.test(line)) {
      if (currentUnit) {
        units.push(currentUnit);
        currentUnit = null;
      }
      currentChapter = extractChapterNumber(line);
      const nextIsHeading =
        /^[A-Z][A-Z\s,&()-]{2,}$/.test(nextLine) && !/^\d+\./.test(nextLine);
      if (nextIsHeading) i++;
      continue;
    }

    // Start of a numbered Section or Rule: "<num>. <text>"
    const unitMatch = line.match(/^(\d+[A-Z]*)\.\s+(.*)$/);
    if (unitMatch && candidateTitle) {
      if (currentUnit) units.push(currentUnit);
      currentUnit = {
        chapter: currentChapter,
        num: unitMatch[1],
        title: candidateTitle.replace(/\.$/, ""),
        lines: [line],
      };
      candidateTitle = null;
      continue;
    }

    // Marginal title line right before "<num>. "
    const looksLikeTitle =
      /^[A-Z][A-Za-z0-9\s,"“”()/-]{2,140}\.?$/.test(line) &&
      !/^\(\d+\)/.test(line) &&
      !/^(TABLE|Sl\.)/i.test(line);

    if (looksLikeTitle && /^(\d+[A-Z]*)\.\s+/.test(nextLine)) {
      candidateTitle = line;
      continue;
    }

    if (currentUnit) {
      currentUnit.lines.push(line);
    }
  }

  if (currentUnit) units.push(currentUnit);

  const chunks = [];

  for (const unit of units) {
    const body = unit.lines.join("\n").trim();
    const breadcrumb = `[${profile.docType} | Chapter ${unit.chapter} | ${profile.unitLabel} ${unit.num}: ${unit.title}]`;

    // TIER 1: Full Section / Rule in 1 chunk (0 overlap)
    if (estimateTokens(body) <= maxTokens) {
      chunks.push({
        chunkId: `${profile.idPrefix}_${unit.num}`,
        docType: profile.docType,
        chapter: unit.chapter,
        [profile.unitField]: unit.num,
        clause: null,
        title: unit.title,
        refs: extractAllRefs(body),
        text: body,
        embedText: `${breadcrumb}\n${body}`,
      });
      continue;
    }

    // TIER 2: Oversized (> maxTokens) -> split cleanly without losing clauses or creating part_1
    const isDefinitions = profile.docType === "ACT_2025" && unit.num === "2";
    const subItems = isDefinitions
      ? splitDefinitionsClauses(body)
      : body
          .split(/(?=\n?\(\d+\)\s)/)
          .map((rawPart, idx) => {
            const part = rawPart.trim();
            if (!part) return null;
            const subMatch = part.match(/^\((\d+)\)/);
            return {
              unitNum: subMatch ? subMatch[1] : String(idx + 1),
              definedTerm: null,
              text: part,
            };
          })
          .filter(Boolean);

    for (const item of subItems) {
      const subHeader = item.definedTerm
        ? `Clause (${item.unitNum}): "${item.definedTerm}"`
        : `Sub-unit (${item.unitNum})`;

      chunks.push({
        chunkId: `${profile.idPrefix}_${unit.num}_${item.unitNum}`,
        docType: profile.docType,
        chapter: unit.chapter,
        [profile.unitField]: unit.num,
        clause: item.unitNum,
        ...(item.definedTerm ? { definedTerm: item.definedTerm } : {}),
        title: unit.title,
        refs: extractAllRefs(item.text),
        text: item.text,
        embedText: `${breadcrumb} | ${subHeader}\n${item.text}`,
      });
    }
  }

  return chunks;
}

async function main() {
  const { batchNum, docKey } = parseArgs(process.argv);
  const profile = DOC_PROFILES[docKey];

  // 1. Run existing PDF parser
  const parsed = await parsePDF(PDF_INPUT_PATH);
  await fs.mkdir(path.dirname(TXT_OUTPUT_PATH), { recursive: true });
  await fs.writeFile(TXT_OUTPUT_PATH, parsed.text, "utf-8");

  // 2. Clean & apply Tier 1 / Tier 2 chunking
  const cleaned = cleanStatutoryText(parsed.text);
  const chunks = chunkStatutoryText(cleaned, profile);

  // 3. Write numbered output JSON
  await fs.mkdir(OUT_DIR, { recursive: true });
  const paddedBatch = String(batchNum).padStart(2, "0");
  const outPath = path.join(OUT_DIR, `${profile.filePrefix}_${paddedBatch}.json`);
  await fs.writeFile(outPath, JSON.stringify(chunks, null, 2), "utf-8");

  console.log(`Batch ${paddedBatch} (${profile.docType}) -> ${outPath} (${chunks.length} chunks)`);
}

main().catch((err) => {
  console.error("Pipeline error:", err.message);
  process.exit(1);
});