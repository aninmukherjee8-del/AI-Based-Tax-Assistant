import { GoogleGenAI } from "@google/genai";
import TaxChunk from "../models/taxChunk.js";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const EMBED_MODEL = "gemini-embedding-001";

function parseDirectLookup(query) {
  // Matches e.g. "section 2(5)", "sec 21", "rule 114B", "chapter II-B"
  const secMatch = query.match(/\b(?:section|sec\.?)\s+(\d+[A-Z]*)(?:\s*\((\d+)\))?/i);
  if (secMatch) {
    return {
      docType: "ACT_2025",
      section: secMatch[1].toUpperCase(),
      ...(secMatch[2] ? { clause: secMatch[2] } : {}),
    };
  }

  const ruleMatch = query.match(/\brule\s+(\d+[A-Z]*)(?:\s*\((\d+)\))?/i);
  if (ruleMatch) {
    return {
      docType: "RULES_2026",
      rule: ruleMatch[1].toUpperCase(),
      ...(ruleMatch[2] ? { clause: ruleMatch[2] } : {}),
    };
  }

  const chapMatch = query.match(/\bchapter\s+([IVXLCDM]+(?:-[A-Z0-9]+)?|\d+[A-Z0-9-]*)\b/i);
  if (chapMatch) {
    return {
      chapter: chapMatch[1].toUpperCase(),
    };
  }

  return null;
}

export async function retrieveRelevantChunks(userQuery, { docType = null, limit = 4 } = {}) {
  let primaryChunks = [];

  // 1. Deterministic metadata lookup first (0 embedding quota used)
  const directFilter = parseDirectLookup(userQuery);
  if (directFilter) {
    const queryFilter = {
      ...directFilter,
      ...(docType ? { docType } : {}),
    };
    primaryChunks = await TaxChunk.find(queryFilter, { embedding: 0 })
      .sort({ section: 1, rule: 1, clause: 1 })
      .limit(limit + 2)
      .lean();
  }

  // 2. Semantic $vectorSearch fallback for conceptual / natural-language questions
  if (primaryChunks.length === 0) {
    const embedRes = await ai.models.embedContent({
      model: EMBED_MODEL,
      contents: userQuery,
    });
    const queryVector = embedRes.embeddings[0].values;

    const vectorStage = {
      $vectorSearch: {
        index: "tax_vector_index",
        path: "embedding",
        queryVector,
        numCandidates: 40,
        limit,
        ...(docType ? { filter: { docType } } : {}),
      },
    };

    primaryChunks = await TaxChunk.aggregate([
      vectorStage,
      { $project: { embedding: 0 } },
      { $addFields: { score: { $meta: "vectorSearchScore" } } },
    ]);
  }

  // 3. 1-Hop Cross-Reference Expansion via `refs`
  const primaryIds = new Set(primaryChunks.map((c) => c.chunkId));
  const hopIds = [
    ...new Set(
      primaryChunks
        .flatMap((c) => c.refs || [])
        .filter((refId) => !primaryIds.has(refId))
    ),
  ];

  const referencedChunks = hopIds.length
    ? await TaxChunk.find({ chunkId: { $in: hopIds } }, { embedding: 0 }).lean()
    : [];

  return { primaryChunks, referencedChunks };
}