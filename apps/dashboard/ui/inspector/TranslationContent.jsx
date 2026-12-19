import { useState } from "react";
import { GenerationControl } from "../Intelligence.jsx";
import { Segmented } from "../primitives.jsx";
import "./inspector-actions.css";

export default function TranslationContent({ original, stored: saved, label, translation, canSwitch, children }) {
  const [language, setLanguage] = useState("translated");
  const { text, mode } = translation;
  const stored = typeof saved === "string" && saved.trim() ? saved : undefined;
  const translated = text || stored;
  const switchable = Boolean((translated && translated !== original) || canSwitch);
  const both = Boolean(text && stored && text !== stored);
  const options = [["translated", "訳文"], ["original", "原文"]];
  if (both) options.push(["stored", "保存済みの訳文"]);
  const readingOriginal = language === "original";
  const readingAi = !readingOriginal && Boolean(text) && !(both && language === "stored");
  return (
    <>
      {(switchable || (mode !== "off" && (mode === "manual" || translation.busy || translation.error || text))) && (
        <div className="inspector-content-actions">
          {switchable && <Segmented label={label} value={language} onChange={setLanguage} options={options} />}
          <GenerationControl {...translation} stored={stored} />
        </div>
      )}
      {!readingOriginal && (readingAi || stored) && <small className="provenance">{readingAi ? "AI 翻訳" : "保存済みの翻訳"}</small>}
      {children(readingOriginal ? original : readingAi ? text : stored || original, readingOriginal)}
    </>
  );
}
