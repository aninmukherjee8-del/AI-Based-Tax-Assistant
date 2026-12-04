import ai from "../config/gemini.js";
import Recommendation from "../models/Recommendation.js";
import TaxChunk from "../models/taxChunk.js";

const EMBED_MODEL = "gemini-embedding-001";
const CHAT_MODEL = "gemini-3.5-flash-lite";

function buildProfileSearchQueries(profileData) {
  const queries = [
    "Income-tax Act 2025 new tax regime vs old regime tax slabs standard deduction",
    "Income-tax Act 2025 Section 124 National Pension System NPS employer contribution deduction",
    "National Pension System NPS exit withdrawal corpus annuity lump sum PFRDA regulations",
  ];

  const age = Number(profileData.age || 30);
  if (age >= 60) {
    queries.push("Senior Citizens Savings Scheme SCSS maximum deposit limit 30 lakh eligibility");
  }
  if (profileData.hasGirlChild || Number(profileData.daughterAge) <= 10) {
    queries.push("Sukanya Samriddhi Account SSA deposit limit eligibility tax exemption");
  }
  if (profileData.totalDeductions > 75000) {
    queries.push("Income-tax Act 2025 Section 123 Schedule XV Public Provident Fund PPF NSC deduction");
  }

  return queries;
}

async function retrieveGroundedRules(profileData) {
  const queries = buildProfileSearchQueries(profileData);
  const chunkMap = new Map();

  for (const q of queries) {
    const embRes = await ai.models.embedContent({
      model: EMBED_MODEL,
      contents: q,
      config: { taskType: "RETRIEVAL_QUERY" }, // 3072 dims, matches your Atlas index
    });

    const queryVector = embRes.embeddings[0].values;

    const hits = await TaxChunk.aggregate([
      {
        $vectorSearch: {
          index: "tax_chunks_vector_index",
          path: "embedding",
          queryVector,
          numCandidates: 40,
          limit: 4,
          filter: {
            superseded: { $eq: false },
            volatile: { $eq: false },
            contains_rate: { $eq: false },
            retrieval_tier: { $eq: "A" },
          },
        },
      },
      {
        $project: {
          embedding: 0,
          score: { $meta: "vectorSearchScore" },
        },
      },
    ]);

    for (const doc of hits) {
      if (!chunkMap.has(doc.chunkId)) {
        chunkMap.set(doc.chunkId, doc);
      }
    }
  }

  // Sort by authority_rank ascending so Rank 1 Gazette amendments & PFRDA rules win
  return Array.from(chunkMap.values())
    .sort((a, b) => (a.authority_rank ?? 10) - (b.authority_rank ?? 10))
    .slice(0, 12);
}

export const generateRecommendations = async (profile) => {
  console.log("===== ENTERED generateRecommendations =====");
  try {
    // Flatten exact numbers so Gemini never misreads nested income objects
    const grossIncome = Number(
      profile.grossIncome ??
      profile.income?.total ??
      profile.income?.salary ??
      0
    );
    const totalDeductions = Number(
      profile.totalDeductions ??
      profile.deductions?.total ??
      0
    );

    const profileData = {
      age: profile.age ?? profile.personal?.age ?? null,
      grossIncome,
      totalDeductions,
      incomeBreakdown: profile.income,
      deductionsBreakdown: profile.deductions,
      taxes: profile.taxes,
      investments: profile.investments,
      expenses: profile.expenses,
    };

    const groundedChunks = await retrieveGroundedRules(profileData);

    const statutoryContext = groundedChunks
      .map(
        (c) =>
          `[${c.chunkId}] (${c.docType} | ${
            c.section ? `Section ${c.section}` : c.rule ? `Rule ${c.rule}` : c.title
          } | Authority Rank ${c.authority_rank ?? 2})\n${c.text}`
      )
      .join("\n\n---\n\n");

    const prompt = `You are an expert Indian Chartered Accountant for Tax Year 2026-27 (Income-tax Act, 2025 & PFRDA 2025 Regulations).

TAXPAYER PROFILE (Use these EXACT numbers—never invent a different income):
${JSON.stringify(profileData, null, 2)}

GROUNDED STATUTORY RULES & SCHEMES:
${statutoryContext}

STRICT RULES:
1. **Exact Numbers Only:** Use the exact \`grossIncome\` (₹${grossIncome.toLocaleString("en-IN")}) and \`totalDeductions\` (₹${totalDeductions.toLocaleString("en-IN")}) from the profile above. Never invent a different salary figure.
2. **NO 1961 Act Citations:** NEVER mention repealed Income-tax Act, 1961 section numbers like \`Section 80C\`, \`Section 80D\`, \`Section 80CCD(1B)\`, or \`Section 80CCD(2)\`. Cite ONLY the Income-tax Act, 2025 sections (e.g., Section 123, Section 124) or PFRDA/Scheme rules present in GROUNDED STATUTORY RULES above.
3. **Regime Consistency:** If \`recommendedRegime\` is \`"New"\`, do NOT tell the user to claim Old-Regime-only deductions (like individual ₹50k NPS or PPF tax deductions). Under the New Regime, highlight employer NPS contributions (Section 124) and tax-free EEE wealth compounding for PPF.
4. **Plain English:** Write crisp, practical, user-friendly text without copying dry gazette wording.

Return ONLY valid JSON using this exact schema:
{
  "recommendedRegime": "New",
  "estimatedSaving": 0,
  "recommendations": [
    {
      "title": "",
      "description": "",
      "priority": "High"
    }
  ],
  "governmentSchemes": [
    {
      "name": "",
      "reason": ""
    }
  ],
  "missingDocuments": [],
  "warnings": [],
  "summary": ""
}`;

    const response = await ai.models.generateContent({
      model: CHAT_MODEL,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
      },
    });

    console.log("RAW GEMINI RESPONSE:");
    console.log(response.text);

    const cleanText = response.text
      .replace(/```json/g, "")
      .replace(/```/g, "")
      .trim();

    const recommendation = JSON.parse(cleanText);

    await Recommendation.findOneAndUpdate(
      { user: profile.user },
      {
        user: profile.user,
        ...recommendation,
      },
      {
        upsert: true,
        new: true,
      }
    );

    console.log("Saved grounded recommendation:", recommendation);
    return recommendation;
  } catch (err) {
    console.error("generateRecommendations error:", err);
    return null;
  }
};