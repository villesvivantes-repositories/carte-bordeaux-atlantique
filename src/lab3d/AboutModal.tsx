import React, { useEffect, useMemo } from 'react';
import { ExternalLink, Info, Scale, X } from 'lucide-react';
import readmeMarkdown from '../../README.md?raw';

export interface AboutModalProps {
  open: boolean;
  onClose: () => void;
}

type MdBlock =
  | { type: 'h1'; text: string }
  | { type: 'h2'; text: string }
  | { type: 'h3'; text: string }
  | { type: 'hr' }
  | { type: 'code'; code: string }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'ul'; items: Array<{ text: string; indent: number }> }
  | { type: 'p'; text: string };

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed);
}

function parseMarkdownBlocks(md: string): MdBlock[] {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i];
    const line = raw.trim();

    if (!line) {
      i++;
      continue;
    }

    if (line.startsWith('```')) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', code: codeLines.join('\n') });
      continue;
    }

    if (/^---+$/.test(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    if (line.startsWith('### ')) {
      blocks.push({ type: 'h3', text: line.slice(4).trim() });
      i++;
      continue;
    }
    if (line.startsWith('## ')) {
      blocks.push({ type: 'h2', text: line.slice(3).trim() });
      i++;
      continue;
    }
    if (line.startsWith('# ')) {
      blocks.push({ type: 'h1', text: line.slice(2).trim() });
      i++;
      continue;
    }

    if (line.startsWith('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    if (/^\s*-\s+/.test(raw)) {
      const items: Array<{ text: string; indent: number }> = [];
      while (i < lines.length && /^\s*-\s+/.test(lines[i])) {
        const m = lines[i].match(/^(\s*)-\s+(.*)$/);
        if (m) {
          items.push({ indent: Math.floor(m[1].length / 2), text: m[2].trim() });
        }
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    const paraLines: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].trim().startsWith('#') &&
      !lines[i].trim().startsWith('```') &&
      !lines[i].trim().startsWith('|') &&
      !/^---+$/.test(lines[i].trim()) &&
      !/^\s*-\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    blocks.push({ type: 'p', text: paraLines.join(' ') });
  }

  return blocks;
}

function renderInline(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /(\*\*\[[^\]]+\]\([^)]+\)\*\*|\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|https?:\/\/[^\s)]+)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    const tok = match[0];
    if (tok.startsWith('**[') && tok.endsWith(')**')) {
      const inner = tok.slice(2, -2);
      const m = inner.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (m) {
        nodes.push(
          <a
            key={keyIdx++}
            href={m[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="font-semibold text-[#1D5B79] dark:text-[#7EC4E0] underline decoration-[#1D5B79]/40 hover:decoration-[#1D5B79]"
          >
            {m[1]}
          </a>,
        );
      }
    } else if (tok.startsWith('[')) {
      const m = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (m) {
        nodes.push(
          <a
            key={keyIdx++}
            href={m[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[#1D5B79] dark:text-[#7EC4E0] underline decoration-[#1D5B79]/40 hover:decoration-[#1D5B79]"
          >
            {m[1]}
          </a>,
        );
      }
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      nodes.push(
        <strong key={keyIdx++} className="font-semibold text-[#141C24] dark:text-[#F8FAFC]">
          {renderInline(tok.slice(2, -2))}
        </strong>,
      );
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      nodes.push(
        <em key={keyIdx++} className="italic">
          {tok.slice(1, -1)}
        </em>,
      );
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      nodes.push(
        <code
          key={keyIdx++}
          className="px-1 py-0.5 rounded bg-[#EDF2F7] dark:bg-[#1E2A36] text-[#1D5B79] dark:text-[#93D5EE] font-mono text-[11px] break-all"
        >
          {tok.slice(1, -1)}
        </code>,
      );
    } else if (tok.startsWith('http://') || tok.startsWith('https://')) {
      nodes.push(
        <a
          key={keyIdx++}
          href={tok}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[#1D5B79] dark:text-[#7EC4E0] underline break-all"
        >
          {tok}
        </a>,
      );
    }
    lastIdx = tokenRe.lastIndex;
  }

  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes;
}

export function AboutModal({ open, onClose }: AboutModalProps) {
  const blocks = useMemo(() => parseMarkdownBlocks(readmeMarkdown), []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="about-modal-title"
      className="fixed inset-0 z-50 bg-[#0F172A]/60 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5 select-text"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[920px] max-h-[88vh] flex flex-col bg-white dark:bg-[#141C24] border border-[#D8E0E8] dark:border-[#283544] rounded-2xl shadow-2xl overflow-hidden text-[#141C24] dark:text-[#ECF2F8]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-[#E2E8F0] dark:border-[#243140] bg-[#F8FAFC] dark:bg-[#10171E] shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Info className="w-4 h-4 text-[#1D5B79] shrink-0" />
            <h2 id="about-modal-title" className="text-sm font-semibold truncate">
              À propos — Carte Bordeaux Atlantique &amp; Gironde
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fermer la fenêtre À propos"
            className="p-1.5 text-[#526273] hover:text-[#141C24] dark:hover:text-white hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36] rounded-lg cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Credits & License Banner */}
        <div className="px-5 py-3 bg-[#F1F6F9] dark:bg-[#18232E] border-b border-[#D8E5EE] dark:border-[#243444] flex flex-wrap items-center justify-between gap-3 text-xs shrink-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-[#526273] dark:text-[#93A5B8]">Réalisé par</span>
            <a
              href="https://villesvivantes.com/"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-semibold text-[#1D5B79] dark:text-[#7EC4E0] hover:underline"
            >
              <span>Villes Vivantes</span>
              <ExternalLink className="w-3 h-3" />
            </a>
          </div>
          <a
            href="https://creativecommons.org/licenses/by-sa/4.0/deed.fr"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white dark:bg-[#141C24] border border-[#D8E0E8] dark:border-[#283544] font-medium text-[#141C24] dark:text-[#ECF2F8] hover:border-[#1D5B79] transition-colors"
            title="Lire le texte complet de la licence Creative Commons Attribution - Partage dans les Mêmes Conditions 4.0 International"
          >
            <Scale className="w-3.5 h-3.5 text-[#1D5B79] dark:text-[#7EC4E0]" />
            <span>Licence CC BY-SA 4.0</span>
            <ExternalLink className="w-3 h-3 text-[#64748B]" />
          </a>
        </div>

        {/* Scrollable README Content */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3.5 text-xs sm:text-[13px] leading-relaxed text-[#334155] dark:text-[#CBD5E1]">
          {blocks.map((block, idx) => {
            switch (block.type) {
              case 'h1':
                return (
                  <h1
                    key={idx}
                    className="text-lg font-bold text-[#141C24] dark:text-white tracking-tight"
                  >
                    {renderInline(block.text)}
                  </h1>
                );
              case 'h2':
                return (
                  <h2
                    key={idx}
                    className="text-sm sm:text-[15px] font-bold text-[#141C24] dark:text-white pt-2"
                  >
                    {renderInline(block.text)}
                  </h2>
                );
              case 'h3':
                return (
                  <h3
                    key={idx}
                    className="text-xs sm:text-[13px] font-semibold text-[#1D5B79] dark:text-[#7EC4E0] pt-1.5"
                  >
                    {renderInline(block.text)}
                  </h3>
                );
              case 'hr':
                return <hr key={idx} className="border-[#E2E8F0] dark:border-[#243140] my-2" />;
              case 'p':
                return <p key={idx}>{renderInline(block.text)}</p>;
              case 'code':
                return (
                  <pre
                    key={idx}
                    className="bg-[#0F172A] text-[#E2E8F0] rounded-xl px-3.5 py-2.5 overflow-x-auto font-mono text-[11px] leading-relaxed"
                  >
                    <code>{block.code}</code>
                  </pre>
                );
              case 'ul':
                return (
                  <ul key={idx} className="space-y-1.5 pl-4 list-disc">
                    {block.items.map((item, j) => (
                      <li
                        key={j}
                        className={item.indent > 0 ? 'ml-4 list-[circle]' : undefined}
                      >
                        {renderInline(item.text)}
                      </li>
                    ))}
                  </ul>
                );
              case 'table':
                return (
                  <div
                    key={idx}
                    className="overflow-x-auto rounded-xl border border-[#E2E8F0] dark:border-[#283544]"
                  >
                    <table className="w-full text-left border-collapse text-[11px] sm:text-xs">
                      <thead className="bg-[#F8FAFC] dark:bg-[#1A2430] text-[#141C24] dark:text-[#ECF2F8]">
                        <tr>
                          {block.headers.map((h, hi) => (
                            <th
                              key={hi}
                              className="px-3 py-2 font-semibold border-b border-[#E2E8F0] dark:border-[#283544] whitespace-nowrap"
                            >
                              {renderInline(h)}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#243140]">
                        {block.rows.map((row, ri) => (
                          <tr
                            key={ri}
                            className="hover:bg-[#F8FAFC]/80 dark:hover:bg-[#1A2430]/60 align-top"
                          >
                            {row.map((cell, ci) => (
                              <td key={ci} className="px-3 py-2">
                                {renderInline(cell)}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                );
            }
          })}
        </div>

        {/* Footer */}
        <div className="px-5 py-2.5 border-t border-[#E2E8F0] dark:border-[#243140] bg-[#F8FAFC] dark:bg-[#10171E] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#64748B] dark:text-[#93A5B8] shrink-0">
          <span>
            ©{' '}
            <a
              href="https://villesvivantes.com/"
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-[#1D5B79] dark:text-[#7EC4E0] hover:underline"
            >
              Villes Vivantes
            </a>{' '}
            ·{' '}
            <a
              href="https://creativecommons.org/licenses/by-sa/4.0/deed.fr"
              target="_blank"
              rel="noopener noreferrer"
              className="hover:underline"
            >
              CC BY-SA 4.0
            </a>
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1 rounded-lg bg-[#1D5B79] hover:bg-[#174A63] text-white font-semibold cursor-pointer"
          >
            Fermer
          </button>
        </div>
      </div>
    </div>
  );
}
