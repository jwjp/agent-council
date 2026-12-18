import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowUpRight } from "lucide-react";
import { linkKind } from "./links";

export const MarkdownContent = memo(function MarkdownContent({
  text,
  onFile,
  onWeb,
}: {
  text: string;
  onFile: (href: string) => void;
  onWeb: (href: string) => void;
}) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url, key) =>
          key === "href" && linkKind(url) !== "blocked" ? url : ""
        }
        components={{
          a: ({ href, children }) => {
            const kind = href ? linkKind(href) : "blocked";
            const open = () => {
              if (href && kind === "file") onFile(href);
              else if (href && kind === "web") onWeb(href);
            };
            // Project file links carry no real href: middle-click, "open in new
            // window" or a drag must not send a relative path to the page's own
            // server or open an extra webview. They open only through onFile.
            return (
              <a
                href={kind === "web" ? href : undefined}
                role="link"
                tabIndex={0}
                title={kind === "file" ? href : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  open();
                }}
                onAuxClick={(e) => e.preventDefault()}
                onKeyDown={(e) => {
                  if (kind !== "web" && e.key === "Enter") {
                    e.preventDefault();
                    open();
                  }
                }}
              >
                {children}
                <ArrowUpRight size={11} />
              </a>
            );
          },
          table: ({ children }) => (
            <div className="table-scroll">
              <table>{children}</table>
            </div>
          ),
          pre: ({ children }) => (
            <div className="code-block">
              <pre>{children}</pre>
            </div>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
