import { Fragment, useMemo } from "react";
import { Marked, Tokenizer } from "marked";
import "./markdown.css";

const cjk = /[ー\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const cjkPunctuation = /(?=[\u3000-\u303f\uff01-\uff60\uffe0-\uffe6])[\p{P}\p{S}]/u;
const boldOpening = new RegExp(String.raw`^\*\*(?!\*)(?:[\p{Ps}\p{Pi}]|${cjkPunctuation.source})`, "u");
const boldClosingPunctuation = new RegExp(
  String.raw`(?<![*_~])(?:[\p{Pe}\p{Pf}]|${cjkPunctuation.source})(?=\*\*(?!\*)${cjk.source})`, "gu",
);
const markdown = new Marked({
  hooks: {
    emStrongMask(mask) {
      return mask.replace(boldClosingPunctuation, "a");
    },
  },
  tokenizer: {
    emStrong(source, mask, previous) {
      if (cjk.test(previous) && boldOpening.test(source)) {
        return Tokenizer.prototype.emStrong.call(this, source, mask, " ");
      }
      return false;
    },
  },
});

function httpLink(value) {
  if (!/^https?:\/\//i.test(value)) return undefined;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? value : undefined;
  } catch {
    return undefined;
  }
}

function render(tokens) {
  return tokens?.map((token, index) => <Fragment key={index}>{node(token)}</Fragment>);
}

function listItem(item, index) {
  const [first, second, ...rest] = item.tokens;
  const inlineCheckbox = first?.type === "paragraph" && first.tokens[0]?.type === "checkbox";
  const checkbox = inlineCheckbox ? first.tokens[0] : first;
  if (checkbox?.type !== "checkbox") return <li key={index}>{render(item.tokens)}</li>;

  const labelTokens = inlineCheckbox ? first.tokens.slice(1) : second?.type === "text" ? [second] : [];
  const remaining = !inlineCheckbox && second?.type === "text" ? rest : item.tokens.slice(1);
  return <li key={index} className="markdown-task">
    <label>
      <input type="checkbox" checked={checkbox.checked} disabled />
      <span>{render(labelTokens)}</span>
    </label>
    {render(remaining)}
  </li>;
}

function node(token) {
  const content = render(token.tokens) ?? token.text;
  switch (token.type) {
    case "heading": {
      const Heading = "h" + token.depth;
      return <Heading>{content}</Heading>;
    }
    case "paragraph": return <p>{content}</p>;
    case "strong": return <strong>{content}</strong>;
    case "em": return <em>{content}</em>;
    case "del": return <del>{content}</del>;
    case "blockquote": return <blockquote>{content}</blockquote>;
    case "codespan": return <code>{token.text}</code>;
    case "code": return <pre tabIndex={0}><code>{token.text}</code></pre>;
    case "br": return <br />;
    case "hr": return <hr />;
    case "space": return null;
    case "image": return token.text;
    case "link": {
      const href = httpLink(token.href);
      return href ? <a href={href} target="_blank" rel="noreferrer">{content}</a> : content;
    }
    case "list": {
      const List = token.ordered ? "ol" : "ul";
      return <List start={token.ordered ? token.start : undefined}>
        {token.items.map(listItem)}
      </List>;
    }
    case "table":
      return <div className="markdown-table" tabIndex={0}>
        <table>
          <thead><tr>{token.header.map((cell, index) => <th scope="col" key={index}>{render(cell.tokens)}</th>)}</tr></thead>
          <tbody>{token.rows.map((row, index) => <tr key={index}>
            {row.map((cell, column) => <td key={column}>{render(cell.tokens)}</td>)}
          </tr>)}</tbody>
        </table>
      </div>;
    default: return content ?? token.raw;
  }
}

export default function Markdown({ text, className = "", ref }) {
  const tokens = useMemo(() => markdown.lexer(text), [text]);
  const plain = tokens.every((token) => token.type === "space" ||
    (token.type === "paragraph" && token.tokens.every((inline) => inline.type === "text")));
  return <div ref={ref} className={`markdown-copy ${className}`}>{plain ? <p>{text}</p> : render(tokens)}</div>;
}
