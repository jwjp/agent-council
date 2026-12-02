import { useEffect, useState } from "react";
import { ChevronRight, FileText, Folder, Search, X } from "lucide-react";
import { api } from "./api";
import { useFileLink } from "./file-preview";
import type { DraftAttachment } from "./types";

export interface ProjectEntry {
  path: string;
  name: string;
  directory: boolean;
  fingerprint?: string | null;
}
export interface Listing {
  entries: ProjectEntry[];
  truncated: boolean;
}
export function fileQuery(path = "", query = "") {
  return `/files/list?path=${encodeURIComponent(path)}&query=${encodeURIComponent(query)}`;
}
export function mentionAt(text: string, caret: number) {
  const match = /(?:^|\s)@([^@{}\n]*)$/.exec(text.slice(0, caret));
  return match ? { start: caret - match[1].length - 1, query: match[1] } : null;
}
export function insertMention(text: string, start: number, end: number, path: string) {
  const token = `@{${path}}`;
  return { text: text.slice(0, start) + token + text.slice(end), caret: start + token.length };
}
export function selectedFiles(text: string) {
  return [...new Set([...text.matchAll(/@\{([^{}]+)\}/g)].map((match) => match[1]))];
}
export function draftAttachments(text: string, fingerprints: Map<string, string>): DraftAttachment[] {
  return selectedFiles(text).flatMap((path) => {
    const fingerprint = fingerprints.get(path);
    return fingerprint ? [{ path, fingerprint }] : [];
  });
}
export function removeSelectedFile(text: string, path: string) {
  return text.replace(/@\{([^{}]+)\}\s*/g, (token, found: string) => found === path ? "" : token);
}
export function FileChips({ text, ko, onRemove }: { text: string; ko: boolean; onRemove: (path: string) => void }) {
  const files = selectedFiles(text);
  if (!files.length) return null;
  return <div className="file-chips" aria-label={ko ? "선택한 파일" : "Selected files"}>{files.map((path) =>
    <button key={path} type="button" title={path} onClick={() => onRemove(path)} aria-label={`${ko ? "선택 해제" : "Remove file"}: ${path}`}><FileText size={12} /><span>{path}</span><X size={12} /></button>
  )}</div>;
}
export function ProjectFiles({
  folder,
  ko,
  onClose,
  onSelect,
  load,
  onOpen: suppliedOpen,
  canSelect = true,
}: {
  folder: string;
  ko: boolean;
  onClose: () => void;
  onSelect: (entry: ProjectEntry) => void;
  load?: (path: string, query: string) => Promise<Listing>;
  onOpen?: (path: string) => void;
  canSelect?: boolean;
}) {
  const defaultOpen = useFileLink();
  const onOpen = suppliedOpen || defaultOpen;
  const [path, setPath] = useState("");
  const [query, setQuery] = useState("");
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setListing(null);
    setError("");
    void (load ? load(query ? "" : path, query) : api<Listing>(fileQuery(query ? "" : path, query)))
      .then((value) => { if (live) setListing(value); })
      .catch((cause) => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [folder, path, query]);
  const crumbs = path ? path.split("/") : [];
  return (
    <section className="project-files" aria-label={ko ? "프로젝트 파일" : "Project files"}>
      <header>
        <strong>{ko ? "프로젝트 파일" : "Project files"}</strong>
        <span className="grow" />
        <button className="icon-button" onClick={onClose} aria-label={ko ? "닫기" : "Close"}><X size={15} /></button>
      </header>
      <label className="project-search"><Search size={14} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={ko ? "파일 검색" : "Search files"} aria-label={ko ? "파일 검색" : "Search files"} /></label>
      {!query && <nav className="project-crumbs" aria-label={ko ? "폴더 경로" : "Folder path"}>
        <button onClick={() => setPath("")}>{folder.split(/[\\/]/).at(-1) || folder}</button>
        {crumbs.map((part, index) => <span key={index}><ChevronRight size={11} /><button onClick={() => setPath(crumbs.slice(0, index + 1).join("/"))}>{part}</button></span>)}
      </nav>}
      <div className="project-file-list">
        {error && <p role="alert">{error}</p>}
        {!listing && !error && <p>{ko ? "파일을 불러오는 중…" : "Loading files…"}</p>}
        {listing?.entries.map((entry) => <div className="project-file-row" key={entry.path}>
          <button className="project-file-name" onClick={() => entry.directory ? (setQuery(""), setPath(entry.path)) : onOpen(entry.path)} title={entry.path}>
            {entry.directory ? <Folder size={14} /> : <FileText size={14} />}
            <span>{query ? entry.path : entry.name}</span>
          </button>
          {!entry.directory && canSelect && <button className="project-attach" onClick={() => onSelect(entry)} aria-label={`${ko ? "요청에 추가" : "Add to request"}: ${entry.path}`}>@</button>}
        </div>)}
        {listing && !listing.entries.length && <p>{ko ? "일치하는 파일이 없습니다." : "No matching files."}</p>}
        {listing?.truncated && <p>{ko ? "일부 결과만 표시합니다. 검색어를 좁혀주세요." : "Showing a limited set. Narrow the search."}</p>}
      </div>
    </section>
  );
}
