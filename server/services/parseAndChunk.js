import fs from "fs";

const MAX_TOKENS = 1000;
const STRIP_AMENDMENT_NOTES = true; // Set false to keep amendment notes attached

function estimateTokens(text) {
  return Math.ceil(text.trim().split(/\s+/).length * 1.33);
}

function extractSectionRefs(text) {
  const matches = [...text.matchAll(/\bsection\s+(\d+[A-Z]*)/gi)];
  return [...new Set(matches.map((m) => `ACT2025_SEC_${m[1].toUpperCase()}`))];
}

/**
 * Step A: Strip portal banners, page markers, and optional amendment footnotes
 */
export function cleanActText(rawText, { stripAmendments = STRIP_AMENDMENT_NOTES } = {}) {
  const noisePatterns = [
    /^--\s*\d+\s+of\s+\d+\s*--$/i,
    /^Downloaded\/Printed on\b.*$/i,
    /^Income Tax Department$/i,
    /^Ministry of Finance, Government of India$/i,
    /^INCOME-TAX ACT,\s*\d{4}$/i,
    /^\[\d+\s+OF\s+\d+\]\*?$/i,
    /^\[AS AMENDED BY FINANCE ACT,?\s*\d{4}\]$/i,
    /^An Act to consolidate and amend the law relating to income-tax$/i,
    /^BE it enacted by Parliament in the .* as follows:—$/i,
    /^\*Assented by the President of India\b.*$/i,
    /^सत्यमेव जयते/,
    /^कोष\s*म[ूल]ो\s*दण्ड/,
  ];

  // Footnote lines at page ends typically look like: "1. Sub. by the Act No. 4 of 2026..." or "4. Sub. for "(f)"..."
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
 * Parse chapters & sections, then apply Tier 1 (whole section) and Tier 2 (sub-sections/clauses)
 */
export function chunkCleanedAct(cleanedText, maxTokens = MAX_TOKENS) {
  const lines = cleanedText.split("\n");
  let currentChapter = "PRELIMINARY";

  const sections = [];
  let currentSec = null;
  let candidateTitle = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nextLine = lines[i + 1] || "";

    // 1. Chapter detection (e.g., "CHAPTER I" + "PRELIMINARY" or "CHAPTER II" + "BASIS OF CHARGE")
    if (/^CHAPTER\s+[IVXLCDM-]+$/i.test(line)) {
      if (currentSec) {
        sections.push(currentSec);
        currentSec = null;
      }
      const nextIsChapterTitle = /^[A-Z][A-Z\s,&()-]{2,}$/.test(nextLine) && !/^\d+\./.test(nextLine);
      currentChapter = nextIsChapterTitle ? `${line} - ${nextLine}` : line;
      if (nextIsChapterTitle) i++;
      continue;
    }

    // 2. Section start: "<num>. <text>" immediately preceded by a marginal title line
    const secStartMatch = line.match(/^(\d+[A-Z]*)\.\s+(.*)$/);
    if (secStartMatch && candidateTitle) {
      if (currentSec) sections.push(currentSec);
      currentSec = {
        chapter: currentChapter,
        section: secStartMatch[1],
        title: candidateTitle.replace(/\.$/, ""),
        lines: [line],
      };
      candidateTitle = null;
      continue;
    }

    // 3. Marginal title detection (appears right before "<sectionNumber>. ")
    const looksLikeTitle =
      /^[A-Z][A-Za-z0-9\s,"“”()/-]{2,130}\.?$/.test(line) &&
      !/^\(\d+\)/.test(line) &&
      !/^(TABLE|Sl\.)/i.test(line);

    if (looksLikeTitle && /^(\d+[A-Z]*)\.\s+/.test(nextLine)) {
      candidateTitle = line;
      continue;
    }

    // 4. Append body lines to current section
    if (currentSec) {
      currentSec.lines.push(line);
    }
  }

  if (currentSec) sections.push(currentSec);

  // Build Tier 1 and Tier 2 chunks
  const chunks = [];

  for (const sec of sections) {
    const body = sec.lines.join("\n").trim();
    const breadcrumb = `[ACT_2025 | ${sec.chapter} | Section ${sec.section}: ${sec.title}]`;
    const refs = extractSectionRefs(body);

    // TIER 1: Whole section fits within token limit -> 1 chunk, 0 overlap
    if (estimateTokens(body) <= maxTokens) {
      chunks.push({
        chunkId: `ACT2025_SEC_${sec.section}`,
        docType: "ACT_2025",
        chapter: sec.chapter,
        section: sec.section,
        subUnit: null,
        title: sec.title,
        refs,
        text: body,
        embedText: `${breadcrumb}\n${body}`,
      });
      continue;
    }

    // TIER 2: Oversized section (> maxTokens), e.g., Section 2 ("Definitions")
    // For Section 2, split on top-level defined terms: `(1) "accountant"`, `(5) "agricultural income"`
    // For other oversized sections, split on top-level sub-sections: `(1) ...`, `(2) ...`
    const isDefinitions = sec.section === "2";
    const splitRegex = isDefinitions
      ? /(?=\n?\(\d+\)\s+[“"]?[\w\s-]+[”"]?\s+(?:means|shall have|includes)\b)/
      : /(?=\n?\(\d+\)\s)/;

    const rawParts = body.split(splitRegex);

    rawParts.forEach((rawPart, idx) => {
      const part = rawPart.trim();
      if (!part) return;

      const unitMatch = part.match(/^\((\d+)\)/);
      const unitNum = unitMatch ? unitMatch[1] : `part_${idx + 1}`;

      let definedTerm = null;
      if (isDefinitions) {
        const termMatch = part.match(/^\(\d+\)\s+[“"]([^”"]+)[”"]/);
        if (termMatch) definedTerm = termMatch[1];
      }

      const subHeader = definedTerm
        ? `Clause (${unitNum}): "${definedTerm}"`
        : `Sub-section (${unitNum})`;

      chunks.push({
        chunkId: `ACT2025_SEC_${sec.section}_${unitNum}`,
        docType: "ACT_2025",
        chapter: sec.chapter,
        section: sec.section,
        subUnit: unitNum,
        ...(definedTerm ? { definedTerm } : {}),
        title: sec.title,
        refs: extractSectionRefs(part),
        text: part,
        embedText: `${breadcrumb} | ${subHeader}\n${part}`,
      });
    });
  }

  return chunks;
}

// --- CLI Runner for testing on rule1-extracted.txt ---
if (process.argv[2]) {
  const inputFile = process.argv[2];
  const outputFile = process.argv[3] || "./chunks_output.json";

  const raw = fs.readFileSync(inputFile, "utf-8");
  const cleaned = cleanActText(raw);
  const chunks = chunkCleanedAct(cleaned);

  fs.writeFileSync(outputFile, JSON.stringify(chunks, null, 2), "utf-8");
  console.log(`Generated ${chunks.length} chunks -> ${outputFile}`);
  console.log(
    chunks.map((c) => ({
      chunkId: c.chunkId,
      chapter: c.chapter,
      tokens: estimateTokens(c.text),
      refs: c.refs,
    }))
  );
}