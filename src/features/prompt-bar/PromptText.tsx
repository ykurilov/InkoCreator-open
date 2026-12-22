import { splitMentions, type MentionKind } from "@shared/prompt-mentions";
import "./prompt-bar.css";

export function PromptText({ prompt, references, className }: { prompt: string; references?: readonly { kind: MentionKind }[]; className?: string }) {
  const countOf = (kind: MentionKind) => references?.filter((r) => r.kind === kind).length;
  return (
    <span className={className ? `prompt-text ${className}` : "prompt-text"}>
      {splitMentions(prompt).map((part, index) => {
        if (part.kind === "text") return part.text;
        const count = countOf(part.of);
        if (count === 0) return part.text;
        return <span key={index} className={count !== undefined && part.number > count ? "mention mention--missing" : "mention"}>{part.text}</span>;
      })}
    </span>
  );
}
