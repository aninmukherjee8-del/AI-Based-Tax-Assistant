// import { generateChatResponse } from "../services/chatService.js";

// export const sendMessage = async (req, res) => {

//     try {
//         const { message, history } = req.body;
//         if (!message || message.trim() === "") {
//             return res.status(400).json({
//                 success: false,
//                 message: "Message is required"
//             });
//         }
//         const reply = await generateChatResponse(
//             message,
//             history || []
//         );
//         res.json({
//             success: true,
//             reply
//         });
//     } catch (err) {
//         console.error(err);
//         res.status(500).json({
//             success: false,
//             message: "Something went wrong"
//         });
//     }
// };

import { GoogleGenAI } from "@google/genai";
import { retrieveRelevantChunks } from "../services/ragService.js";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const CHAT_MODEL = "gemini-2.5-flash";

export async function askTaxAssistant(req, res) {
  try {
    const { question, docType } = req.body;
    const userTaxProfile = req.userTaxProfile || null;

    if (!question || !question.trim()) {
      return res.status(400).json({ error: "Question is required." });
    }

    // Retrieve more chunks when the user asks a broad, multi-point, or "how to" question
    const isBroadQuery = /\b(all|elaborate|detail|everything|complete|things to keep in mind|calculate|computation|how to|guide|rules for|steps)\b/i.test(
      question
    );

    const { primaryChunks, referencedChunks } = await retrieveRelevantChunks(question, {
      docType: docType || null,
      limit: isBroadQuery ? 10 : 5,
    });

    const allCitations = [...primaryChunks, ...referencedChunks];

    const statutoryContext = allCitations
      .map(
        (c) =>
          `[${c.chunkId}] (${c.docType} | Chapter ${c.chapter || "-"} | ${
            c.section ? `Section ${c.section}` : `Rule ${c.rule}`
          }${c.clause ? `(${c.clause})` : ""} - ${c.title})\n${c.text}`
      )
      .join("\n\n---\n\n");

    const profileBlock = userTaxProfile
      ? `USER TAX PROFILE:\n${JSON.stringify(userTaxProfile, null, 2)}`
      : "USER TAX PROFILE: Not provided.";

    const prompt = `You are TaxBuddy, a thorough and approachable Indian Income-tax advisor for Tax Year 2026-27 (Income-tax Act, 2025 & Income-tax Rules, 2026).
Base your answer strictly on the facts in STATUTORY PROVISIONS below—never invent rules or cite outside laws—and rewrite every concept in your own clear, natural, everyday English.

STRICT TRANSLATION & STRUCTURE RULES:
1. **Zero PDF Copy-Pasting:** Never repeat dry statutory sentences, gazette phrasing, or dictionary-style lines like '"X" means...'. Translate every legal provision into natural, conversational explanations as if explaining tax rules to a client in simple words. Do NOT start with greetings like "Hello! I'm TaxBuddy...".
2. **Elaborate, Complete Coverage:** Cover ALL distinct points, rules, conditions, thresholds, and exceptions present in STATUTORY PROVISIONS. Group related points under clear, numbered bold headings (for example: **1. Check Your Residential Status**, **2. Identify Taxable Income Sources**, **3. Apply Exemptions & Deductions**, **4. Key Exceptions & Special Rules**).
3. **Explain How Each Rule Works:** Under each heading, write detailed, easy-to-follow bullet points (2–3 sentences per bullet) explaining the practical meaning, followed by the exact section or rule in parentheses at the end, like **(Section 5)** or **(Rule 21)**.
4. **Personalize When Profile Exists:** If USER TAX PROFILE is provided below, add a **What This Means For Your Tax Profile** section using their exact figures.
5. **End With a Quick Summary:** Always finish with a **Quick Summary** section containing 3–5 crisp, plain-English takeaway bullets that recap the entire answer at a glance.

${profileBlock}

STATUTORY PROVISIONS:
${statutoryContext}

USER QUESTION:
${question}`;

    const response = await ai.models.generateContent({
      model: CHAT_MODEL,
      contents: prompt,
      config: {
        temperature: 0.3,
        maxOutputTokens: 2500,
      },
    });

    const answerText = response.text || "";

    // Keep only citations that Gemini actually referenced in its answer
    const usedCitations = allCitations.filter((c) => {
      const secMatch = c.section && new RegExp(`Section\\s+${c.section}\\b`, "i").test(answerText);
      const ruleMatch = c.rule && new RegExp(`Rule\\s+${c.rule}\\b`, "i").test(answerText);
      const idMatch = c.chunkId && answerText.includes(c.chunkId);
      return secMatch || ruleMatch || idMatch;
    });

    const finalCitations = (usedCitations.length > 0 ? usedCitations : primaryChunks).slice(0, 6);

    res.json({
      answer: answerText,
      citations: finalCitations.map(
        ({ chunkId, docType, chapter, section, rule, clause, definedTerm, title, refs, text, score }) => ({
          chunkId,
          docType,
          chapter,
          section,
          rule,
          clause,
          definedTerm,
          title:
            title && !/^[A-Z\s]{1,10}$/.test(title.trim())
              ? title
              : definedTerm
              ? `Definition: ${definedTerm}`
              : title,
          refs,
          text,
          score: score ?? null,
        })
      ),
    });
  } catch (err) {
    console.error("RAG chat error:", err);
    res.status(500).json({ error: "Failed to generate tax response." });
  }
}