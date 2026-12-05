import ai from "../config/gemini.js";
import Recommendation from "../models/Recommendation.js";
import TaxChunk from "../models/taxChunk.js";

const EMBED_MODEL = "gemini-embedding-001";
const CHAT_MODEL = "gemini-3.5-flash-lite";
const VECTOR_INDEX = "tax_vector_index"; // must match the Atlas index name exactly

// ---- Tunables -------------------------------------------------------------
const TAX_RULE_LIMIT = 8;
const TAX_HITS_PER_QUERY = 4;
const SCHEME_HITS_PER_QUERY = 3;
const MAX_CHUNKS_PER_SCHEME = 2;
const MAX_SCHEME_CHUNKS = 30;
const MIN_SCHEME_SCORE = 0.6; // Atlas cosine score is 0-1; raise if noisy results appear
const EMBED_BATCH_SIZE = 50;

// ---- Vector-search filters ------------------------------------------------
const TAX_FILTER = {
  superseded: { $eq: false },
  volatile: { $eq: false },
  contains_rate: { $eq: false },
  retrieval_tier: { $eq: "A" },
};

// Scheme PDFs are full of limits/rates, so don't filter on contains_rate/volatile,
// and don't require a retrieval_tier (many chunks have none). This is applied as a
// normal $match AFTER the vector search, so chunks with missing fields still pass.
// Once you know your scheme docs' `docType` value, add it to a vector pre-filter
// (docType is an indexed filter field) to keep Act sections out of scheme results.
const SCHEME_MATCH = {
  superseded: { $ne: true },
};

// ---- Small helpers --------------------------------------------------------
const num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
const inr = (n) => Number(n || 0).toLocaleString("en-IN");
const sumNumbers = (obj) =>
  Object.values(obj ?? {}).reduce((s, v) => (Number.isFinite(Number(v)) ? s + Number(v) : s), 0);
const mapToObj = (m) => (m instanceof Map ? Object.fromEntries(m) : m ?? {});
const tri = (v) => (typeof v === "boolean" ? v : undefined); // true / false / unknown

function ageFromUser(user) {
  const dob = user?.profile?.dob;
  if (dob) {
    const d = new Date(dob);
    if (!Number.isNaN(d.getTime())) {
      return Math.floor((Date.now() - d.getTime()) / (365.25 * 24 * 3600 * 1000));
    }
  }
  return num(user?.profile?.age);
}

/**
 * Build eligibility facts from the User profile and TaxProfile data.
 * Anything we can't determine stays "unknown" and is reported to the LLM.
 */
function deriveFlags(tp, user, grossIncome) {
  const p = user?.profile ?? {};
  const inc = tp.income ?? {};
  const ded = tp.deductions ?? {};
  const exp = tp.expenses ?? {};
  const inv = tp.investments ?? {};

  const profileAge = num(p.age);
  const resolvedAge = Number.isFinite(profileAge) ? profileAge : ageFromUser(user);
  const ageKnown = Number.isFinite(resolvedAge);
  const age = ageKnown ? resolvedAge : 30; // assumed only for broad age-range checks

  const gender = String(p.gender || "").toLowerCase();
  const isFemale = /^(f|female|woman)/.test(gender);
  const genderKnown = isFemale || /^(m|male|man|o|other)/.test(gender);

  const employment = String(p.employmentType ?? "").toLowerCase();

  return {
    age,
    ageKnown,
    gross: grossIncome,
    isFemale,
    genderKnown,
    employment: employment || (num(inc.business) > 0 && !(num(inc.salary) > 0) ? "self-employed" : "salaried"),

    // inferred from income / deductions
    isSalaried: num(inc.salary) > 0 || Object.keys(mapToObj(tp.epfBreakdown)).length > 0,
    isSelfEmployed: num(inc.business) > 0 || /self|business|profession|freelanc/.test(employment),
    hasCapitalGains: num(inc.capitalGains) > 0,
    interestIncome: num(inc.interestIncome) || 0,
    hasHomeLoan: num(ded.homeLoanInterest) > 0,
    hasEducationLoan: num(ded.section80E) > 0,
    hasEducationExpense: num(exp.education) > 0, // proxy for a school/college-going dependant
    isLowIncome: grossIncome > 0 && grossIncome <= 500000,

    // explicit answers (true / false / undefined = unknown)
    girlChild: tri(p.familyDetails?.hasDaughterUnder10),
    childUnder18: tri(p.familyDetails?.hasChildUnder18),
    isFarmer: tri(p.isFarmer) === true,
    isDisabled: tri(p.isDisabled) === true,

    // what they already use (so we suggest headroom, not duplicates)
    alreadyUsing: [
      num(inv.ppf) > 0 && `PPF (₹${inr(inv.ppf)})`,
      (num(inv.nps) > 0 || num(ded.nps) > 0) && `NPS (₹${inr(num(inv.nps) || num(ded.nps))})`,
      num(inv.elss) > 0 && `ELSS (₹${inr(inv.elss)})`,
      num(inv.ulip) > 0 && `ULIP (₹${inr(inv.ulip)})`,
      num(inv.fd5Year) > 0 && `5-year tax-saving FD (₹${inr(inv.fd5Year)})`,
    ].filter(Boolean),
  };
}

/**
 * Scheme catalog. `when(f)` returns:
 *   true     -> search it, eligible on the facts we have
 *   "maybe"  -> search it, but eligibility depends on `condition` (unknown to us)
 *   false    -> skip
 * Edit this list to match what's actually in your PDFs.
 */
const SCHEME_CATALOG = [
  // ---- Savings & retirement ----
  {
    id: "PPF",
    name: "Public Provident Fund",
    queries: [
      "Public Provident Fund PPF account eligibility annual deposit limit lock-in tenure",
      "PPF partial withdrawal loan against PPF extension after maturity",
    ],
  },
  {
    id: "NPS",
    name: "National Pension System",
    queries: [
      "National Pension System NPS Tier I Tier II eligibility contribution limits who can open account",
      "NPS tax benefit employer contribution Section 124 corporate NPS",
    ],
  },
  {
    id: "EPF",
    name: "EPF / VPF",
    when: (f) => f.isSalaried,
    queries: ["Employees Provident Fund EPF Voluntary Provident Fund VPF contribution limit interest tax treatment"],
  },
  {
    id: "NSC",
    name: "National Savings Certificate",
    queries: ["National Savings Certificate NSC eligibility tenure investment limit tax treatment of interest"],
  },
  {
    id: "KVP",
    name: "Kisan Vikas Patra",
    queries: ["Kisan Vikas Patra KVP eligibility doubling period minimum investment"],
  },
  {
    id: "POSTOFFICE",
    name: "Post Office Savings (TD / RD / MIS)",
    queries: [
      "Post Office Time Deposit TD Recurring Deposit RD eligibility tenure deposit limit",
      "Post Office Monthly Income Scheme POMIS maximum investment single joint account",
    ],
  },
  {
    id: "MSSC",
    name: "Mahila Samman Savings Certificate",
    condition: "applies to women only (gender not in profile)",
    when: (f) => (f.isFemale ? true : f.genderKnown ? false : "maybe"),
    queries: ["Mahila Samman Savings Certificate eligibility deposit limit tenure partial withdrawal"],
  },
  {
    id: "CG_BONDS",
    name: "Capital gains exemption bonds",
    when: (f) => f.hasCapitalGains,
    queries: [
      "capital gains exemption investment in specified bonds NHAI REC Section 54EC Income-tax Act 2025 limit lock-in",
      "Capital Gains Account Scheme deposit exemption residential house",
    ],
  },

  // ---- Children ----
  {
    id: "SSY",
    name: "Sukanya Samriddhi Yojana",
    condition: "only if you have a daughter under 10 (family details not in profile)",
    when: (f) => {
      if (f.girlChild === true) return true;
      if (f.girlChild === false) return false;
      return f.age >= 22 && f.age <= 50 ? "maybe" : false; // unknown -> conditional
    },
    queries: [
      "Sukanya Samriddhi Account eligibility girl child age deposit limit maturity withdrawal for education marriage",
    ],
  },
  {
    id: "NPS_VATSALYA",
    name: "NPS Vatsalya",
    condition: "only if you have a child under 18 (family details not in profile)",
    when: (f) => {
      if (f.childUnder18 === true) return true;
      if (f.childUnder18 === false) return false;
      return f.hasEducationExpense ? "maybe" : false;
    },
    queries: ["NPS Vatsalya minor subscriber account eligibility contribution conversion to regular NPS"],
  },

  // ---- Seniors ----
  {
    id: "SCSS",
    name: "Senior Citizens Savings Scheme",
    condition: "only if you are 60 or above (age not in profile)",
    when: (f) => (f.ageKnown ? f.age >= 60 : f.interestIncome > 50000 ? "maybe" : false),
    queries: ["Senior Citizens Savings Scheme SCSS eligibility age maximum deposit limit tenure extension"],
  },
  {
    id: "PMVVY",
    name: "Pradhan Mantri Vaya Vandana Yojana",
    condition: "only if you are 60 or above (age not in profile)",
    when: (f) => (f.ageKnown ? f.age >= 60 : f.interestIncome > 50000 ? "maybe" : false),
    queries: ["Pradhan Mantri Vaya Vandana Yojana PMVVY pension senior citizens purchase price limit"],
  },
  {
    id: "AB_VAY_VANDANA",
    name: "Ayushman Vay Vandana",
    when: (f) => f.ageKnown && f.age >= 70,
    queries: ["Ayushman Vay Vandana card age 70 and above health cover eligibility"],
  },

  // ---- Insurance / social security ----
  {
    id: "PMJJBY",
    name: "PM Jeevan Jyoti Bima Yojana",
    when: (f) => f.age >= 18 && f.age <= 50,
    queries: ["Pradhan Mantri Jeevan Jyoti Bima Yojana PMJJBY age eligibility premium life cover"],
  },
  {
    id: "PMSBY",
    name: "PM Suraksha Bima Yojana",
    when: (f) => f.age >= 18 && f.age <= 70,
    queries: ["Pradhan Mantri Suraksha Bima Yojana PMSBY accident insurance premium eligibility"],
  },
  {
    id: "APY",
    name: "Atal Pension Yojana",
    when: (f) => f.age >= 18 && f.age <= 40,
    queries: ["Atal Pension Yojana APY eligibility age 18 to 40 pension amount contribution income tax payer not eligible"],
  },
  {
    id: "PMJAY",
    name: "Ayushman Bharat PM-JAY",
    when: (f) => f.isLowIncome || f.isFarmer,
    queries: ["Ayushman Bharat PM-JAY health cover eligibility beneficiary families"],
  },
  {
    id: "DISABILITY",
    name: "Disability benefits",
    when: (f) => f.isDisabled,
    queries: ["persons with disability scheme benefit deduction eligibility certificate requirement"],
  },

  // ---- Business / self-employed / farmers ----
  {
    id: "MUDRA",
    name: "PM Mudra Yojana",
    when: (f) => f.isSelfEmployed,
    queries: ["Pradhan Mantri MUDRA Yojana Shishu Kishor Tarun loan limit eligibility collateral free"],
  },
  {
    id: "BUSINESS_CREDIT",
    name: "Business credit schemes",
    when: (f) => f.isSelfEmployed,
    queries: [
      "Stand-Up India PMEGP credit guarantee scheme MSME loan subsidy eligibility",
      "PM SVANidhi street vendor working capital loan eligibility",
    ],
  },
  {
    id: "PM_KISAN",
    name: "Farmer schemes",
    when: (f) => f.isFarmer,
    queries: [
      "PM-KISAN income support eligibility land holding benefit instalments",
      "Kisan Credit Card KCC PM Fasal Bima Yojana crop insurance eligibility",
    ],
  },

  // ---- Housing / education ----
  {
    id: "PMAY",
    name: "PM Awas Yojana",
    when: (f) => f.hasHomeLoan || f.gross <= 1800000,
    queries: ["Pradhan Mantri Awas Yojana interest subsidy home loan income category eligibility first-time buyer"],
  },
  {
    id: "EDU_LOAN",
    name: "Education loan schemes",
    when: (f) => f.hasEducationLoan || f.hasEducationExpense,
    queries: ["education loan interest subsidy scheme PM Vidyalaxmi eligibility income limit"],
  },
];

function buildTaxQueries(profileData) {
  const queries = [
    "Income-tax Act 2025 new tax regime vs old regime tax slabs standard deduction",
    "Income-tax Act 2025 Section 124 National Pension System NPS employer contribution deduction",
    "National Pension System NPS exit withdrawal corpus annuity lump sum PFRDA regulations",
  ];
  if (profileData.totalDeductions > 75000) {
    queries.push("Income-tax Act 2025 Section 123 Schedule XV Public Provident Fund PPF NSC deduction");
  }
  return queries;
}

function buildSearchPlan(profileData, flags) {
  const plan = [];
  const conditional = []; // schemes whose eligibility depends on unknown facts

  for (const q of buildTaxQueries(profileData)) {
    plan.push({ kind: "tax", label: "TAX", query: q });
  }

  for (const scheme of SCHEME_CATALOG) {
    const gate = scheme.when ? scheme.when(flags) : true;
    if (!gate) continue;
    if (gate === "maybe") {
      conditional.push({ id: scheme.id, name: scheme.name, condition: scheme.condition });
    }
    for (const q of scheme.queries) {
      plan.push({ kind: "scheme", label: scheme.id, query: q });
    }
  }

  // Discovery queries: catch schemes in your PDFs that aren't in the catalog
  const discovery = [
    "government scheme eligibility criteria benefits who can apply documents required",
    "small savings scheme interest tax treatment premature closure rules",
    "social security insurance pension scheme low premium coverage unorganised sector",
    `Government schemes and savings options suitable for a ${flags.age}-year-old ${flags.employment} taxpayer with annual income of Rs ${inr(flags.gross)}`,
  ];
  for (const q of discovery) {
    plan.push({ kind: "scheme", label: "DISCOVERY", query: q });
  }

  return { plan, conditional };
}

const EXPECTED_DIMS = 3072; // must match your Atlas index

async function embedOne(q) {
  const res = await ai.models.embedContent({
    model: EMBED_MODEL,
    contents: q,
    config: { taskType: "RETRIEVAL_QUERY" },
  });
  return res.embeddings[0].values;
}

async function embedQueries(queries) {
  const vectors = [];
  for (let i = 0; i < queries.length; i += EMBED_BATCH_SIZE) {
    const batch = queries.slice(i, i + EMBED_BATCH_SIZE);
    let batchVectors = [];
    try {
      const res = await ai.models.embedContent({
        model: EMBED_MODEL,
        contents: batch,
        config: { taskType: "RETRIEVAL_QUERY" },
      });
      batchVectors = (res.embeddings ?? []).map((e) => e.values);
    } catch (err) {
      console.error("Batch embedding failed:", err.message);
    }

    // If the SDK returned anything other than one vector per query, embed one-by-one
    if (batchVectors.length !== batch.length) {
      console.warn(
        `Batch embedding returned ${batchVectors.length} vectors for ${batch.length} queries; falling back to one-by-one`
      );
      batchVectors = await Promise.all(batch.map(embedOne));
    }
    vectors.push(...batchVectors);
  }

  const bad = vectors.filter((v) => !Array.isArray(v) || v.length !== EXPECTED_DIMS).length;
  if (bad) {
    console.warn(
      `${bad}/${vectors.length} embeddings have unexpected dimensions (expected ${EXPECTED_DIMS}, first has ${vectors[0]?.length})`
    );
  }
  return vectors;
}

async function vectorSearch(queryVector, { filter, match, limit }) {
  const fetchLimit = match ? limit * 3 : limit; // over-fetch when post-filtering
  const pipeline = [
    {
      $vectorSearch: {
        index: VECTOR_INDEX,
        path: "embedding",
        queryVector,
        numCandidates: Math.max(fetchLimit * 20, 100),
        limit: fetchLimit,
        ...(filter ? { filter } : {}),
      },
    },
    { $project: { embedding: 0, score: { $meta: "vectorSearchScore" } } },
  ];
  if (match) pipeline.push({ $match: match }, { $limit: limit });
  return TaxChunk.aggregate(pipeline);
}

const byAuthorityThenScore = (a, b) =>
  (a.authority_rank ?? 10) - (b.authority_rank ?? 10) || b.score - a.score;

/** Runs only when every search returns 0 hits - prints what's actually in your collection/index. */
async function diagnoseEmptyRetrieval(queryVector) {
  console.warn("===== RETRIEVAL RETURNED 0 HITS FOR ALL QUERIES - DIAGNOSING =====");
  try {
    console.log("DB / collection:", TaxChunk.db?.name, "/", TaxChunk.collection?.name);

    const total = await TaxChunk.countDocuments();
    const withEmbedding = await TaxChunk.countDocuments({ embedding: { $exists: true, $type: "array" } });
    console.log(`Documents: ${total} total, ${withEmbedding} with an embedding array`);

    const sample = await TaxChunk.findOne({ embedding: { $exists: true } }).lean();
    if (sample) {
      console.log("Sample chunk fields:", {
        chunkId: sample.chunkId,
        embeddingLength: sample.embedding?.length,
        superseded: sample.superseded,
        volatile: sample.volatile,
        contains_rate: sample.contains_rate,
        retrieval_tier: sample.retrieval_tier,
        authority_rank: sample.authority_rank,
        types: {
          superseded: typeof sample.superseded,
          volatile: typeof sample.volatile,
          contains_rate: typeof sample.contains_rate,
          retrieval_tier: typeof sample.retrieval_tier,
        },
      });
    }

    const breakdown = await TaxChunk.aggregate([
      { $group: { _id: { docType: "$docType", tier: "$retrieval_tier" }, count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ]);
    console.log(
      "docType x retrieval_tier breakdown:",
      breakdown.map((b) => `${b._id.docType ?? "(none)"} | tier ${b._id.tier ?? "(none)"} = ${b.count}`)
    );

    for (const field of ["retrieval_tier", "superseded", "volatile", "contains_rate"]) {
      console.log(`Distinct ${field}:`, await TaxChunk.distinct(field));
    }

    try {
      const indexes = await TaxChunk.collection.listSearchIndexes().toArray();
      console.log(
        "Atlas search indexes:",
        JSON.stringify(
          indexes.map((i) => ({ name: i.name, status: i.status, queryable: i.queryable, definition: i.latestDefinition })),
          null,
          2
        )
      );
    } catch (e) {
      console.log("Could not list search indexes:", e.message);
    }

    console.log("Query vector length:", queryVector?.length);
    const unfiltered = await TaxChunk.aggregate([
      {
        $vectorSearch: { index: VECTOR_INDEX, path: "embedding", queryVector, numCandidates: 100, limit: 3 },
      },
      { $project: { embedding: 0, score: { $meta: "vectorSearchScore" } } },
    ]);
    console.log(
      `UNFILTERED probe returned ${unfiltered.length} hits`,
      unfiltered.length
        ? "-> index works, so your FILTER is excluding everything (check distinct values above)"
        : "-> index/collection/dimension problem, not the filter"
    );
  } catch (err) {
    console.error("Diagnosis failed:", err.message);
  }
}

async function retrieveGroundedRules(profileData, flags) {
  const { plan, conditional } = buildSearchPlan(profileData, flags);
  const vectors = await embedQueries(plan.map((p) => p.query));

  const results = await Promise.all(
    plan.map((item, i) =>
      vectorSearch(vectors[i], {
        filter: item.kind === "tax" ? TAX_FILTER : undefined,
        match: item.kind === "scheme" ? SCHEME_MATCH : undefined,
        limit: item.kind === "tax" ? TAX_HITS_PER_QUERY : SCHEME_HITS_PER_QUERY,
      }).catch((err) => {
        console.error(`Vector search failed for "${item.query}":`, err.message);
        return [];
      })
    )
  );

  if (process.env.DEBUG_RETRIEVAL || results.every((r) => r.length === 0)) {
    await diagnoseEmptyRetrieval(vectors[0]);
  }

  const taxMap = new Map();
  const schemeMap = new Map();

  plan.forEach((item, i) => {
    const target = item.kind === "tax" ? taxMap : schemeMap;
    for (const doc of results[i]) {
      if (item.kind === "scheme" && doc.score < MIN_SCHEME_SCORE) continue;
      const existing = target.get(doc.chunkId);
      if (existing) {
        existing.score = Math.max(existing.score, doc.score);
        existing.labels.add(item.label);
      } else {
        target.set(doc.chunkId, { ...doc, labels: new Set([item.label]) });
      }
    }
  });

  const taxChunks = Array.from(taxMap.values()).sort(byAuthorityThenScore).slice(0, TAX_RULE_LIMIT);

  const taxIds = new Set(taxChunks.map((c) => c.chunkId));
  const perScheme = new Map();
  for (const c of schemeMap.values()) {
    if (taxIds.has(c.chunkId)) continue;
    for (const label of c.labels) {
      if (!perScheme.has(label)) perScheme.set(label, []);
      perScheme.get(label).push(c);
    }
  }

  const picked = new Map();
  for (const [, list] of perScheme) {
    list
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_CHUNKS_PER_SCHEME)
      .forEach((c) => picked.set(c.chunkId, c));
  }

  const schemeChunks = Array.from(picked.values()).sort(byAuthorityThenScore).slice(0, MAX_SCHEME_CHUNKS);

  // Only keep "conditional" notes for schemes that actually had supporting text in the PDFs
  const retrievedLabels = new Set(schemeChunks.flatMap((c) => [...c.labels]));
  const unconfirmed = conditional.filter((u) => retrievedLabels.has(u.id));

  console.log(
    `Retrieved ${taxChunks.length} tax chunks, ${schemeChunks.length} scheme chunks ` +
      `(${unconfirmed.length} conditional) from ${plan.length} queries`
  );

  return { taxChunks, schemeChunks, unconfirmed };
}

function formatChunk(c, showSchemeTag = false) {
  const ref = c.section ? `Section ${c.section}` : c.rule ? `Rule ${c.rule}` : c.title ?? "n/a";
  const tag = showSchemeTag ? ` | Matched: ${Array.from(c.labels).join(", ")}` : "";
  return `[${c.chunkId}] (${c.docType} | ${ref} | Authority Rank ${c.authority_rank ?? 2}${tag})\n${c.text}`;
}

/** Names/types of documents the user already uploaded (best-effort; adjust to your Document model). */
async function loadUploadedDocs(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  try {
    const { default: Doc } = await import("../models/Document.js");
    const docs = await Doc.find({ _id: { $in: ids } }).lean();
    return docs.map((d) =>
      [d.type, d.docType, d.documentType, d.category, d.name, d.fileName, d.originalName, d.title]
        .filter(Boolean)
        .join(" ")
    );
  } catch {
    return [];
  }
}

/**
 * Deterministic checklist: which supporting documents does THIS profile need,
 * minus anything that looks already uploaded. No LLM involved.
 */
function computeMissingDocuments(tp, uploadedTexts) {
  const inc = tp.income ?? {};
  const ded = tp.deductions ?? {};
  const exp = tp.expenses ?? {};
  const inv = tp.investments ?? {};
  const taxes = tp.taxes ?? {};
  const have = uploadedTexts.join(" | ");

  const checklist = [
    { label: "Form 16 or salary slips", needed: num(inc.salary) > 0, match: /form\s*-?\s*16|salary|pay\s*slip/i },
    {
      label: "Annual Information Statement (AIS) / tax credit statement to verify TDS",
      needed: num(taxes.tds) > 0,
      match: /26\s*as|\bais\b|annual information|tax credit/i,
    },
    {
      label: "Bank / FD interest certificates",
      needed: num(inc.interestIncome) > 0,
      match: /interest|\bfd\b|bank/i,
    },
    {
      label: "Capital gains statement from your broker or mutual fund",
      needed: num(inc.capitalGains) > 0,
      match: /capital|gain|broker|contract note/i,
    },
    {
      label: "Rental income details and property tax receipts",
      needed: num(inc.rentalIncome) > 0,
      match: /rental|property tax|municipal/i,
    },
    {
      label: "Rent receipts (and landlord PAN if annual rent is high)",
      needed: num(exp.rent) > 0,
      match: /\brent\b|hra|landlord/i,
    },
    {
      label: "Home loan interest certificate",
      needed: num(ded.homeLoanInterest) > 0,
      match: /home\s*loan|housing|interest certificate/i,
    },
    {
      label: "Education loan interest certificate",
      needed: num(ded.section80E) > 0,
      match: /education.*loan|loan.*interest|interest certificate/i,
    },
    {
      label: "Proof of tax-saving investments (PPF, ELSS, life insurance, 5-year FD)",
      needed:
        num(ded.section80C) > 0 ||
        num(inv.ppf) > 0 ||
        num(inv.elss) > 0 ||
        num(inv.ulip) > 0 ||
        num(inv.fd5Year) > 0,
      match: /ppf|elss|\blic\b|ulip|investment|proof|fixed deposit|\bfd\b/i,
    },
    {
      label: "NPS contribution statement",
      needed: num(ded.nps) > 0 || num(inv.nps) > 0,
      match: /\bnps\b|pran|pension/i,
    },
    {
      label: "Health insurance premium receipts / medical bills",
      needed: num(ded.section80D) > 0 || num(exp.insurance) > 0 || num(exp.medical) > 0,
      match: /insurance|premium|health|medical/i,
    },
    {
      label: "Donation receipts from registered institutions",
      needed: num(ded.section80G) > 0,
      match: /donation|receipt/i,
    },
    {
      label: "EPF passbook / UAN statement",
      needed: Object.keys(mapToObj(tp.epfBreakdown)).length > 0,
      match: /\bepf\b|\buan\b|passbook/i,
    },
    {
      label: "Business accounts: profit & loss, balance sheet, GST returns",
      needed: num(inc.business) > 0,
      match: /profit|loss|balance sheet|\bgst\b|business/i,
    },
    {
      label: "Advance tax / self-assessment tax challans",
      needed: num(taxes.advanceTax) > 0 || num(taxes.selfAssessmentTax) > 0,
      match: /challan|advance tax|self.?assessment/i,
    },
  ];

  return checklist.filter((c) => c.needed && !c.match.test(have)).map((c) => c.label);
}

const mergeUnique = (...lists) => {
  const seen = new Set();
  const out = [];
  for (const item of lists.flat()) {
    if (typeof item !== "string" || !item.trim()) continue;
    const key = item.trim().toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item.trim());
    }
  }
  return out;
};

function computeEstimatedSaving(tp, llmSchemeSaving, confirmedSchemes) {
  const s = tp.taxSummary ?? {};
  const oldTax = num(s.oldRegimeTax);
  const newTax = num(s.newRegimeTax);
  const regimeSaving =
    Number.isFinite(oldTax) && Number.isFinite(newTax)
      ? Math.abs(oldTax - newTax)
      : 0;

  const hasConfirmedScheme = confirmedSchemes.some((scheme) => scheme.eligibility === "Eligible");
  const schemeSaving = num(llmSchemeSaving);
  const additionalSaving =
    hasConfirmedScheme && Number.isFinite(schemeSaving) && schemeSaving > 0
      ? schemeSaving
      : 0;

  return Math.round(regimeSaving + additionalSaving);
}

async function loadUser(userId) {
  try {
    const { default: User } = await import("../models/User.js");
    return await User.findById(userId)
      .select("profile.age profile.dob profile.gender profile.familyDetails profile.employmentType")
      .lean();
  } catch {
    return null;
  }
}

// ---- Main -----------------------------------------------------------------
export const generateRecommendations = async (profile, userDoc = null) => {
  console.log("===== ENTERED generateRecommendations =====");
  try {
    // Work with a plain object (Mongoose docs + Maps don't JSON.stringify well)
    const tp = typeof profile.toObject === "function" ? profile.toObject() : profile;

    const grossIncome = sumNumbers(tp.income);
    const totalDeductions = sumNumbers(tp.deductions);

    const user = userDoc ?? (await loadUser(tp.user));
    const flags = deriveFlags(tp, user, grossIncome);

    const uploadedDocs = await loadUploadedDocs(tp.documents);
    const missingDocuments = computeMissingDocuments(tp, uploadedDocs);
    console.log(
      `Documents: ${tp.documents?.length ?? 0} linked, ${uploadedDocs.length} readable, ${missingDocuments.length} missing`
    );

    const profileData = {
      age: flags.ageKnown ? flags.age : null,
      grossIncome,
      totalDeductions,
      incomeBreakdown: tp.income,
      deductionsBreakdown: tp.deductions,
      taxes: tp.taxes,
      investments: tp.investments,
      expenses: tp.expenses,
      taxSummary: tp.taxSummary,
      salaryBreakdown: mapToObj(tp.salaryBreakdown),
      epfBreakdown: mapToObj(tp.epfBreakdown),
    };

    const { taxChunks, schemeChunks, unconfirmed } = await retrieveGroundedRules(profileData, flags);

    const statutoryContext = taxChunks.map((c) => formatChunk(c)).join("\n\n---\n\n");
    const schemeContext = schemeChunks.map((c) => formatChunk(c, true)).join("\n\n---\n\n");

    const dataGaps = [
      !flags.ageKnown && "Age is not available (assumed 30 only for broad age-range checks).",
      !flags.genderKnown && "Gender is not available.",
      flags.girlChild === undefined && "Whether the taxpayer has a daughter under 10 is not available.",
      flags.childUnder18 === undefined && "Whether the taxpayer has a child under 18 is not available.",
    ].filter(Boolean);

    const prompt = `You are an expert Indian Chartered Accountant for Tax Year 2026-27 (Income-tax Act, 2025 & PFRDA 2025 Regulations).

TAXPAYER PROFILE (Use these EXACT numbers—never invent a different income):
${JSON.stringify(profileData, null, 2)}

DERIVED FACTS (use for eligibility checks):
${JSON.stringify(
  {
    age: flags.ageKnown ? flags.age : null,
    genderKnown: flags.genderKnown,
    isFemale: flags.isFemale,
    hasDaughterUnder10: flags.girlChild ?? null,
    hasChildUnder18: flags.childUnder18 ?? null,
    employment: flags.employment,
    isSalaried: flags.isSalaried,
    isSelfEmployed: flags.isSelfEmployed,
    hasHomeLoan: flags.hasHomeLoan,
    hasEducationLoan: flags.hasEducationLoan,
    hasCapitalGains: flags.hasCapitalGains,
    alreadyUsing: flags.alreadyUsing,
  },
  null,
  2
)}

DATA GAPS (facts we do NOT know — never assume them):
${dataGaps.length ? dataGaps.map((g) => `- ${g}`).join("\n") : "- none"}

CONDITIONAL SCHEMES (eligibility depends on a fact we don't know):
${
  unconfirmed.length
    ? unconfirmed.map((u) => `- ${u.name}: ${u.condition}`).join("\n")
    : "- none"
}

MISSING DOCUMENTS (already computed from the profile):
${missingDocuments.length ? missingDocuments.map((d) => `- ${d}`).join("\n") : "- none"}

GROUNDED STATUTORY RULES (tax law):
${statutoryContext}

GROUNDED GOVERNMENT SCHEMES & SAVINGS INSTRUMENTS (eligibility, limits, benefits):
${schemeContext}

STRICT RULES:
1. **Exact Numbers Only:** Use the exact \`grossIncome\` (₹${inr(grossIncome)}) and \`totalDeductions\` (₹${inr(totalDeductions)}) from the profile above. Never invent a different salary figure.
2. **NO 1961 Act Citations:** NEVER mention repealed Income-tax Act, 1961 section numbers like \`Section 80C\`, \`Section 80D\`, \`Section 80E\`, \`Section 80G\`, \`Section 80CCD(1B)\`, or \`Section 80CCD(2)\`. The profile keys such as \`section80C\` are legacy field names only; refer to them by purpose (e.g. "your tax-saving investments") and cite ONLY Income-tax Act, 2025 sections (e.g., Section 123, Section 124) or PFRDA/Scheme rules present in the grounded context above.
3. **Regime and savings:** Keep \`recommendedRegime\` consistent with \`taxSummary.recommendedRegime\` when it is available. Set \`estimatedSaving\` to the additional annual INR tax savings from government schemes in this response whose \`eligibility\` is exactly \`"Eligible"\`, supported by the grounded scheme context and taxpayer profile. Do NOT include the old-vs-new regime tax difference; the server adds that separately. Do not count investment principal, projected investment returns, unconfirmed schemes, or benefits already reflected in the regime tax difference. Set this field to 0 only when no confirmed scheme has a supportable additional tax-saving amount. If the regime is \`"New"\`, do NOT tell the user to claim Old-Regime-only deductions (like individual ₹50k NPS or PPF tax deductions). Under the New Regime, highlight employer NPS contributions (Section 124) and tax-free EEE wealth compounding for PPF.
4. **Plain English:** Write crisp, practical, user-friendly text without copying dry gazette wording.
5. **Government Schemes (IMPORTANT):**
   - Recommend as many genuinely suitable schemes as the context supports (target 6-10; fewer only if the context truly has fewer; never pad).
   - Every scheme MUST come from the GOVERNMENT SCHEMES context above. Put the supporting chunk ids (the text inside [ ]) in \`sourceChunkIds\`. Do not recommend schemes from memory.
   - Check eligibility against the profile. Skip schemes the taxpayer clearly does not qualify for.
   - For every scheme listed under CONDITIONAL SCHEMES, set \`eligibility\` to "Check eligibility" and start \`reason\` with the condition in plain words. Never assume the unknown fact is true.
   - For schemes in \`alreadyUsing\`, do not present them as new; instead explain remaining headroom against the limit stated in the context.
   - Order by best fit first and tie each scheme to the taxpayer's real numbers where possible.
   - State key limits (deposit caps, age limits, tenure) exactly as written in the context.
6. **Rates:** Do NOT state interest rates or premium amounts unless they appear in the context chunk. Otherwise say the rate is notified periodically and should be checked.
7. **Data gaps:** If DATA GAPS is not empty, add one short entry to \`warnings\` telling the user that adding the missing details (age, gender, family) will unlock more accurate scheme matches.

8. **Missing documents:** Copy every item under MISSING DOCUMENTS into \`missingDocuments\` word for word. Add another entry only if a deduction or scheme you recommend clearly needs a document not listed. Never return an empty list when MISSING DOCUMENTS has items.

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
      "eligibility": "Eligible | Likely eligible | Check eligibility",
      "reason": "",
      "keyBenefit": "",
      "keyLimit": "",
      "sourceChunkIds": []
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
        temperature: 0.2,
        maxOutputTokens: 8192,
      },
    });

    const cleanText = response.text.replace(/```json/g, "").replace(/```/g, "").trim();
    const recommendation = JSON.parse(cleanText);

    // Computed checklist always wins; the model's extras are merged in, duplicates removed
    recommendation.missingDocuments = mergeUnique(missingDocuments, recommendation.missingDocuments);

    // Keep the regime aligned with profile calculations.
    recommendation.recommendedRegime =
      tp.taxSummary?.recommendedRegime ?? recommendation.recommendedRegime ?? "New";

    // Drop any scheme whose cited chunks weren't actually retrieved (anti-hallucination)
    const validIds = new Set(schemeChunks.map((c) => c.chunkId));
    if (Array.isArray(recommendation.governmentSchemes)) {
      const before = recommendation.governmentSchemes.length;
      recommendation.governmentSchemes = recommendation.governmentSchemes.filter(
        (s) => Array.isArray(s.sourceChunkIds) && s.sourceChunkIds.some((id) => validIds.has(id))
      );
      console.log(`Schemes kept after grounding check: ${recommendation.governmentSchemes.length}/${before}`);
    }

    recommendation.estimatedSaving = computeEstimatedSaving(
      tp,
      recommendation.estimatedSaving,
      Array.isArray(recommendation.governmentSchemes) ? recommendation.governmentSchemes : []
    );

    await Recommendation.findOneAndUpdate(
      { user: tp.user },
      { user: tp.user, ...recommendation },
      { upsert: true, returnDocument: "after" }
    );

    console.log("Saved grounded recommendation:", recommendation);
    return recommendation;
  } catch (err) {
    console.error("generateRecommendations error:", err);
    return null;
  }
};