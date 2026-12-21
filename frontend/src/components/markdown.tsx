"use client";

import dynamic from "next/dynamic";

import { cn } from "@/lib/utils";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import { Textarea } from "./ui/textarea";

// The parser is a large chunk: fetched the first time some Markdown is shown, not with every page.
const MarkdownRender = dynamic(() => import("./markdown-render"), {
  ssr: false,
  loading: () => null,
});

export function Markdown({ children, className }: { children: string; className?: string }) {
  if (!children?.trim()) return null;
  return (
    <div className={cn("markdown text-sm", className)}>
      <MarkdownRender>{children}</MarkdownRender>
    </div>
  );
}

export function MarkdownField({
  id,
  value,
  onChange,
  placeholder,
  rows = 3,
}: {
  id?: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  rows?: number;
}) {
  return (
    <Tabs defaultValue="write" className="gap-1">
      <TabsList className="h-7 self-end">
        <TabsTrigger value="write" className="h-5 px-2 text-xs">
          Write
        </TabsTrigger>
        <TabsTrigger value="preview" className="h-5 px-2 text-xs">
          Preview
        </TabsTrigger>
      </TabsList>
      <TabsContent value="write">
        <Textarea
          id={id}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          rows={rows}
          className="font-mono text-[13px]"
        />
      </TabsContent>
      <TabsContent value="preview">
        <div className="min-h-[72px] rounded-md border px-3 py-2">
          {value.trim() ? (
            <Markdown>{value}</Markdown>
          ) : (
            <p className="text-sm text-muted-foreground">Nothing to preview</p>
          )}
        </div>
      </TabsContent>
    </Tabs>
  );
}
