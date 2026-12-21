"use client";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/** The Markdown parser (react-markdown + GFM), in its own chunk: pages load it only when they show Markdown. */
export default function MarkdownRender({ children }: { children: string }) {
  return <ReactMarkdown remarkPlugins={[remarkGfm]}>{children}</ReactMarkdown>;
}
