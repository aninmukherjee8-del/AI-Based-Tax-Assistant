import React, { useState, useEffect, useRef } from "react";
import { Bot, Send, BookOpen, X, ArrowUpRight } from "lucide-react";
import api from "../services/api.js";
import ReactMarkdown from "react-markdown";
export default function AiTaxChatTab({ auditRiskScore, userTaxProfile = null }) {
  const [chatMessages, setChatMessages] = useState([
    {
      sender: "bot",
      text: "Hey! 🤖 I'm TaxBuddy, grounded in the Income-tax Act, 2025 and Rules, 2026. Ask me about specific sections, rules, definitions, deductions, or your audit risk.",
      citations: [],
    },
  ]);
  const [chatInput, setChatInput] = useState("");
  const [docTypeFilter, setDocTypeFilter] = useState(""); // "" | "ACT_2025" | "RULES_2026"
  const [chatIsTyping, setChatIsTyping] = useState(false);
  const [activeChunk, setActiveChunk] = useState(null);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const chatBottomRef = useRef(null);

  useEffect(() => {
    if (chatBottomRef.current) {
      chatBottomRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [chatMessages, chatIsTyping]);

 const sendQuestion = async (rawQuestion) => {
    const trimmed = rawQuestion.trim();
    if (!trimmed || chatIsTyping) return;

    setChatMessages((prev) => [...prev, { sender: "user", text: trimmed }]);
    setChatInput("");
    setChatIsTyping(true);

    try {
      const { data } = await api.post("/tax-chat/ask", {
        question: trimmed,
        docType: docTypeFilter || null,
        auditRiskScore,
        userTaxProfile,
      });

      setChatMessages((prev) => [
        ...prev,
        {
          sender: "bot",
          text: data.answer,
          citations: data.citations || [],
        },
      ]);
    } catch (err) {
      const errMsg =
        err?.response?.data?.error ||
        err?.message ||
        "Failed to retrieve statutory answer";

      setChatMessages((prev) => [
        ...prev,
        {
          sender: "bot",
          text: `Couldn't fetch from statutory RAG right now: ${errMsg}`,
          citations: [],
        },
      ]);
    } finally {
      setChatIsTyping(false);
    }
  };

  const handleChatSendMessage = (e) => {
    if (e) e.preventDefault();
    sendQuestion(chatInput);
  };

  const handleInspectRef = async (refId) => {
    const allLoaded = chatMessages.flatMap((m) => m.citations || []);
    const cached = allLoaded.find((c) => c.chunkId === refId);
    if (cached) {
      setActiveChunk(cached);
      return;
    }

    setDrawerLoading(true);
    try {
      const { data: chunk } = await api.get(
        `/tax-chat/chunk/${encodeURIComponent(refId)}`
      );
      setActiveChunk(chunk);
    } catch (err) {
      const errMsg =
        err?.response?.data?.error ||
        "Referenced provision not found in database yet.";

      setActiveChunk({
        chunkId: refId,
        docType: "REFERENCE",
        title: "Cross-Reference Lookup",
        text: errMsg,
        refs: [],
      });
    } finally {
      setDrawerLoading(false);
    }
  };
  return (
    <div className="flex-1 flex bg-slate-900/40 border border-slate-800/80 rounded-3xl backdrop-blur-xl h-137.5 overflow-hidden animate-mascot-slide-in text-xs">
      {/* Main Chat Column */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Header */}
        <div className="bg-slate-900/60 border-b border-slate-800/80 px-6 py-4 flex items-center justify-between gap-3">
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400">
              <Bot className="w-6 h-6" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">TaxBuddy AI Assistant</h3>
              <p className="text-[10px] text-emerald-400 font-semibold flex items-center mt-0.5">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 mr-1.5 animate-pulse" />
                Grounded in Income-tax Act, 2025 & Rules, 2026
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <select
              value={docTypeFilter}
              onChange={(e) => setDocTypeFilter(e.target.value)}
              className="text-[10px] font-bold bg-slate-950 border border-slate-800 text-slate-300 px-2.5 py-1.5 rounded-lg focus:outline-none focus:border-emerald-500"
            >
              <option value="">Act + Rules</option>
              <option value="ACT_2025">Act, 2025 Only</option>
              <option value="RULES_2026">Rules, 2026 Only</option>
            </select>

            <button
              onClick={() => {
                setChatMessages([
                  {
                    sender: "bot",
                    text: "Chat history cleared. Ask me about any section, rule, or tax provision!",
                    citations: [],
                  },
                ]);
                setActiveChunk(null);
              }}
              className="text-[10px] font-bold bg-slate-950 hover:bg-slate-900 border border-slate-800 text-slate-400 hover:text-white px-3 py-1.5 rounded-lg transition-all cursor-pointer"
            >
              Clear History
            </button>
          </div>
        </div>

        {/* Messages Scroll Panel */}
        <div className="flex-1 overflow-y-auto p-6 space-y-4 custom-scrollbar text-xs">
         {chatMessages.map((msg, idx) => (
            <div
              key={idx}
              className={`flex ${msg.sender === "user" ? "justify-end" : "justify-start"}`}
            >
              <div
                className={`p-4 rounded-2xl max-w-[82%] leading-relaxed text-left ${
                  msg.sender === "user"
                    ? "bg-emerald-400 text-slate-950! font-semibold rounded-tr-none shadow-md"
                    : "bg-slate-950/80 border border-slate-800/90 text-slate-200 rounded-tl-none shadow-sm"
                }`}
              >
                {msg.sender === "user" ? (
                  <div className="whitespace-pre-wrap text-slate-950!">{msg.text}</div>
                ) : (
                  <div className="space-y-2.5 text-[13px] text-slate-200 leading-6">
                    <ReactMarkdown
                      components={{
                        h3: ({ children }) => (
                          <h3 className="text-xs font-bold uppercase tracking-wider text-emerald-400 mt-3 mb-1">
                            {children}
                          </h3>
                        ),
                        p: ({ children }) => <p className="mb-2 last:mb-0">{children}</p>,
                        ul: ({ children }) => (
                          <ul className="list-disc pl-5 space-y-1.5 my-1.5 marker:text-emerald-400">
                            {children}
                          </ul>
                        ),
                        ol: ({ children }) => (
                          <ol className="list-decimal pl-5 space-y-1.5 my-1.5 marker:text-emerald-400">
                            {children}
                          </ol>
                        ),
                        li: ({ children }) => <li className="pl-1">{children}</li>,
                        strong: ({ children }) => (
                          <strong className="font-semibold text-white">{children}</strong>
                        ),
                        code: ({ children }) => (
                          <code className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-emerald-300 font-mono text-[11px]">
                            {children}
                          </code>
                        ),
                      }}
                    >
                      {msg.text}
                    </ReactMarkdown>
                  </div>
                )}

                {/* Clickable Statutory Citation Pills */}
                {msg.citations?.length > 0 && (
                  <div className="mt-3 pt-2.5 border-t border-slate-800/80 flex flex-wrap gap-1.5">
                    {msg.citations.map((cit) => (
                      <button
                        key={cit.chunkId}
                        type="button"
                        onClick={() => setActiveChunk(cit)}
                        className="inline-flex items-center gap-1 text-[10px] font-semibold px-2.5 py-1 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border border-emerald-500/25 transition cursor-pointer"
                      >
                        <BookOpen className="w-3 h-3 shrink-0" />
                        <span>
                          {cit.section ? `Sec ${cit.section}` : `Rule ${cit.rule}`}
                          {cit.clause ? `(${cit.clause})` : ""}
                        </span>
                        <span className="text-slate-400 truncate max-w-36">
                          · {cit.definedTerm || cit.title}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ))}

          {chatIsTyping && (
            <div className="flex justify-start">
              <div className="bg-slate-950/60 border border-slate-800 text-slate-400 p-3 rounded-2xl rounded-tl-none flex items-center space-x-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-bounce" style={{ animationDelay: "0ms" }} />
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-bounce" style={{ animationDelay: "150ms" }} />
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-bounce" style={{ animationDelay: "300ms" }} />
              </div>
            </div>
          )}
          <div ref={chatBottomRef} />
        </div>

        {/* Chip Suggestions (Updated for Act 2025 & Rules 2026) */}
        <div className="px-6 py-2 border-t border-slate-900 bg-slate-950/40 flex gap-2 overflow-x-auto custom-scrollbar">
          {[
            { label: "Section 2(5) Agricultural Income", q: "Explain agricultural income under Section 2(5)" },
            { label: "Advance Tax (Chapter XIX-C)", q: "What is advance tax under Section 2(4) and Chapter XIX-C?" },
            { label: "Check Audit Risk", q: `My audit risk score is ${auditRiskScore}/100. What statutory compliance rules should I check?` },
            { label: "Assessment Definition", q: "How is assessment defined under Section 2(13)?" },
          ].map((chip, i) => (
            <button
              key={i}
              type="button"
              onClick={() => sendQuestion(chip.q)}
              className="text-[10px] font-bold shrink-0 bg-slate-900 hover:bg-slate-800 border border-slate-800 hover:border-emerald-500/30 text-slate-300 hover:text-emerald-400 px-3.5 py-2 rounded-xl transition-all cursor-pointer"
            >
              {chip.label}
            </button>
          ))}
        </div>

        {/* Text Input Panel */}
        <form onSubmit={handleChatSendMessage} className="p-4 bg-slate-900/60 border-t border-slate-900/80 flex items-center gap-3">
          <input
            type="text"
            placeholder="Ask about Section 2(5), Chapter II-B, Rule 21, or tax definitions..."
            value={chatInput}
            onChange={(e) => setChatInput(e.target.value)}
            className="flex-1 bg-slate-950 border border-slate-800 focus:border-emerald-500 text-xs text-white rounded-xl px-4 py-3 focus:outline-none placeholder-slate-500"
          />
          <button
            type="submit"
            disabled={chatIsTyping}
            className="p-3 bg-emerald-400 hover:bg-emerald-300 disabled:opacity-50 text-slate-950 rounded-xl cursor-pointer transition-colors shadow-lg shadow-emerald-500/10 shrink-0"
          >
            <Send className="w-4.5 h-4.5" />
          </button>
        </form>
      </div>

      {/* Statutory Citation & 1-Hop Drawer */}
      {activeChunk && (
        <aside className="w-80 lg:w-96 border-l border-slate-800 bg-slate-950/90 p-5 flex flex-col overflow-y-auto custom-scrollbar">
          <div className="flex items-start justify-between gap-2 pb-3 border-b border-slate-800">
            <div>
              <span className="text-[10px] font-mono text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded">
                {activeChunk.chunkId}
              </span>
              <h4 className="text-sm font-bold text-white mt-1.5">{activeChunk.title}</h4>
              <p className="text-[10px] text-slate-400 mt-0.5">
                {activeChunk.docType} · Chapter {activeChunk.chapter || "-"}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setActiveChunk(null)}
              className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {drawerLoading ? (
            <div className="py-8 text-center text-slate-400">Loading provision...</div>
          ) : (
            <>
              <div className="mt-4 text-xs text-slate-200 whitespace-pre-wrap leading-relaxed bg-slate-900/60 border border-slate-800/80 rounded-xl p-3.5">
                {activeChunk.text}
              </div>

              {activeChunk.refs?.length > 0 && (
                <div className="mt-4 pt-3 border-t border-slate-800">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-2">
                    Linked Provisions (1-Hop Refs)
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {activeChunk.refs.map((refId) => (
                      <button
                        key={refId}
                        type="button"
                        onClick={() => handleInspectRef(refId)}
                        className="inline-flex items-center gap-1 text-[10px] font-mono px-2.5 py-1 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/25 transition cursor-pointer"
                      >
                        <span>{refId}</span>
                        <ArrowUpRight className="w-3 h-3" />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </aside>
      )}
    </div>
  );
}