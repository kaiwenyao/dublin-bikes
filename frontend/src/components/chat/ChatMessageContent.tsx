import type { Components } from 'react-markdown'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

const markdownComponents: Components = {
  p: ({ children }) => <p className="mb-3 leading-7 last:mb-0">{children}</p>,
  strong: ({ children }) => <strong className="font-semibold text-slate-900">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  h1: ({ children }) => <h3 className="mt-5 mb-2 text-base font-semibold text-slate-900 first:mt-0 last:mb-0">{children}</h3>,
  h2: ({ children }) => <h3 className="mt-4 mb-2 text-base font-semibold text-slate-900 first:mt-0 last:mb-0">{children}</h3>,
  h3: ({ children }) => <h3 className="mt-4 mb-1.5 text-sm font-semibold text-slate-900 first:mt-0 last:mb-0">{children}</h3>,
  ul: ({ children }) => <ul className="my-2 ml-5 list-disc space-y-1 marker:text-[#007EA7] last:mb-0">{children}</ul>,
  ol: ({ children }) => <ol className="my-2 ml-5 list-decimal space-y-1 marker:text-slate-500 last:mb-0">{children}</ol>,
  li: ({ children }) => <li className="pl-0.5 leading-7">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-3 border-l-2 border-[#00A8E8]/50 pl-3.5 text-slate-600 last:mb-0">
      {children}
    </blockquote>
  ),
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="font-medium text-[#007EA7] underline underline-offset-2 hover:text-[#003459]"
    >
      {children}
    </a>
  ),
  code: ({ className, children }) => {
    const isBlock = Boolean(className)
    if (isBlock) {
      return <code className={`font-mono text-xs ${className ?? ''}`}>{children}</code>
    }
    return (
      <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[0.85em] text-slate-800">{children}</code>
    )
  },
  pre: ({ children }) => (
    <pre className="my-3 overflow-x-auto rounded-xl border border-slate-200 bg-slate-50 p-3.5 font-mono text-xs leading-6 last:mb-0">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto rounded-xl border border-slate-200 last:mb-0">
      <table className="w-full border-collapse text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-slate-50 text-slate-700">{children}</thead>,
  th: ({ children }) => (
    <th className="border-b border-slate-200 px-3 py-2 text-left font-semibold">{children}</th>
  ),
  td: ({ children }) => <td className="border-b border-slate-100 px-3 py-2 last:border-b-0">{children}</td>,
  hr: () => <hr className="my-4 border-slate-200" />,
}

interface ChatMessageContentProps {
  content: string
}

export function ChatMessageContent({ content }: ChatMessageContentProps) {
  if (!content) {
    return <span className="text-sm leading-relaxed break-words text-foreground">{'\u00A0'}</span>
  }

  return (
    <div className="text-sm leading-7 break-words text-slate-800 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {content}
      </ReactMarkdown>
    </div>
  )
}
