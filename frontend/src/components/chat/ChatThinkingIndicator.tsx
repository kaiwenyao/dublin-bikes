export function ChatThinkingIndicator() {
  return (
    <div className="flex items-center gap-2.5" role="status" aria-label="Assistant is thinking">
      <div className="flex items-center gap-1" aria-hidden>
        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[#007EA7]/50 [animation-delay:-0.3s]" />
        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[#007EA7]/75 [animation-delay:-0.15s]" />
        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[#007EA7]" />
      </div>
      <span className="text-xs font-medium text-slate-500">Thinking…</span>
    </div>
  )
}