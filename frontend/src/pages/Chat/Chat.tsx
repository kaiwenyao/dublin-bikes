import { useState, useRef, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  chatStreamAPI,
  type ChatLocation,
  type ChatSession,
  type ChatMessageDTO,
  getChatSessionsAPI,
  getChatSessionMessagesAPI,
  deleteChatSessionAPI,
  cancelChatAPI,
} from '@/api/chat'
import { getAccessToken } from '@/api/token'
import { getMeAPI } from '@/api/user'
import { ChatMessageContent } from '@/components/chat/ChatMessageContent'
import { ChatThinkingIndicator } from '@/components/chat/ChatThinkingIndicator'
import { Button } from '@/components/ui/button'
import { needsCurrentLocation } from '@/lib/chat-location-intent'
import { parseBackendUtcDateTime } from '@/lib/datetime'
import { toast } from 'sonner'

type Role = 'user' | 'assistant'

interface Message {
  id: string
  role: Role
  content: string
  stopped?: boolean
}

interface PendingSession {
  chatId: string
  title: string
}

interface SuggestionPrompt {
  label: string
  description: string
  prompt: string
  icon: 'pin' | 'bike' | 'route' | 'compass'
}

const MAX_MESSAGE_LENGTH = 4000

const SUGGESTED_PROMPTS: SuggestionPrompt[] = [
  {
    label: 'Nearest bike station',
    description: 'Find bikes and free docks closest to you.',
    prompt: 'Find the nearest bike station to my current location.',
    icon: 'pin',
  },
  {
    label: 'Nearby stations & docks',
    description: 'See how many stands are free around you.',
    prompt: 'Where can I pick up a bike nearby and how many free docks are there?',
    icon: 'bike',
  },
  {
    label: 'Plan a cycling route',
    description: 'Directions between two places in Dublin.',
    prompt: 'Plan a route from Trinity College to Phoenix Park.',
    icon: 'route',
  },
  {
    label: 'Dublin cycling tips',
    description: 'Practical advice for riding around the city.',
    prompt: 'What are the best tips for cycling safely around Dublin city centre?',
    icon: 'compass',
  },
]

function SuggestionIcon({ name, className = 'h-4.5 w-4.5' }: { name: string; className?: string }) {
  const common = {
    className,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true as const,
  }
  if (name === 'pin') {
    return (
      <svg {...common}>
        <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
        <circle cx="12" cy="10" r="3" />
      </svg>
    )
  }
  if (name === 'route') {
    return (
      <svg {...common}>
        <circle cx="6" cy="19" r="3" />
        <path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15" />
        <circle cx="18" cy="5" r="3" />
      </svg>
    )
  }
  if (name === 'compass') {
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="10" />
        <path d="m16.24 7.76-2.12 6.36-6.36 2.12 2.12-6.36 6.36-2.12z" />
      </svg>
    )
  }
  return <BikeGlyph className={className} />
}

function BikeGlyph({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="5.5" cy="17.5" r="3.5" />
      <circle cx="18.5" cy="17.5" r="3.5" />
      <path d="M15 6a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm-3 11.5V14l-3-3 4-3 2 3h2" />
    </svg>
  )
}

function TrashIcon() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M3 6h18" />
      <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
      <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
    </svg>
  )
}

function PlusIcon() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  )
}

function createWelcomeMessage(): Message {
  return {
    id: 'welcome',
    role: 'assistant',
    content:
      "Hi! I'm your Dublin Bikes assistant. Ask me about bike sharing, stations, or sustainable mobility—or just say hello.",
  }
}

function createEmptyHistoryMessage(): Message {
  return {
    id: 'history-empty',
    role: 'assistant',
    content: 'No messages in this conversation yet.',
  }
}

function mapHistoryToMessages(sessionId: string, history: ChatMessageDTO[]): Message[] {
  return history.map((m, index) => ({
    id: `${m.role}-${index}-${sessionId}`,
    role: m.role,
    content: m.content,
  }))
}

/** Parse streaming response: content frames are {"content": "..."}; terminal frame is [DONE]. */
function parseStreamChunk(raw: string): string {
  const s = raw.trim()
  if (s === '[DONE]') return ''
  try {
    const obj = JSON.parse(s) as { content?: unknown }
    if (obj && typeof obj.content === 'string') return obj.content
    return raw
  } catch {
    return raw
  }
}

function isAbortLikeError(error: unknown): boolean {
  if (error instanceof DOMException) return error.name === 'AbortError'
  if (error instanceof Error) {
    return error.name === 'AbortError' || error.message.toLowerCase().includes('aborted')
  }
  return false
}

function getCurrentChatLocation(signal: AbortSignal): Promise<ChatLocation | undefined> {
  if (!navigator.geolocation) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (position) => {
        if (signal.aborted) {
          resolve(undefined)
          return
        }
        resolve({
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          accuracy_m: position.coords.accuracy,
        })
      },
      () => resolve(undefined),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
    )
  })
}

function formatSessionTimestamp(value?: string): string {
  if (!value) return ''
  const date = parseBackendUtcDateTime(value)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const diffMinutes = Math.floor((now.getTime() - date.getTime()) / 60000)
  if (diffMinutes < 1) return 'Just now'
  if (diffMinutes < 60) return `${diffMinutes}m ago`
  if (diffMinutes < 24 * 60 && date.getDate() === now.getDate()) {
    return `${Math.floor(diffMinutes / 60)}h ago`
  }
  return date.toLocaleDateString('en-IE', {
    day: 'numeric',
    month: 'short',
    ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  })
}

function createFallbackTitle(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (!compact) return 'New conversation'
  if (compact.length <= 36) return compact
  const prefix = compact.slice(0, 36)
  const space = prefix.lastIndexOf(' ')
  return `${space >= 18 ? prefix.slice(0, space) : prefix}…`
}

function extractChatId(value: string): string {
  const normalizedValue = value.trim()
  if (!normalizedValue) return ''
  const marker = '_chat_'
  const markerIndex = normalizedValue.indexOf(marker)
  if (markerIndex >= 0) return normalizedValue.slice(markerIndex + marker.length)
  return normalizedValue
}

function findSessionIdByChatId(
  sessionList: ChatSession[],
  targetChatId: string
): string | null {
  const normalizedChatId = extractChatId(targetChatId)
  if (!normalizedChatId) return null
  const matchedSession = sessionList.find(
    (session) => extractChatId(session.id) === normalizedChatId
  )
  return matchedSession?.id ?? null
}

function getLastUserTextBefore(messages: Message[], fromIndex: number): string {
  for (let i = fromIndex - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user' && messages[i]?.content.trim()) {
      return messages[i]?.content ?? ''
    }
  }
  return ''
}

function sessionDisplayTitle(session: ChatSession): string {
  return session.title?.trim() || 'New conversation'
}

export default function Chat() {
  const navigate = useNavigate()
  const [messages, setMessages] = useState<Message[]>([createWelcomeMessage()])
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [resumingReply, setResumingReply] = useState(false)
  const [chatId, setChatId] = useState('')
  const [sessions, setSessions] = useState<ChatSession[]>([])
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [pendingSession, setPendingSession] = useState<PendingSession | null>(null)
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null)
  const [sessionPendingDelete, setSessionPendingDelete] = useState<ChatSession | null>(null)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null)
  const [mobileHistoryOpen, setMobileHistoryOpen] = useState(false)

  const deleteDialogRef = useRef<HTMLDialogElement>(null)
  const mobileDrawerRef = useRef<HTMLDialogElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const messageListRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const chatIdSuffixRef = useRef('')
  const chatIdInitPromiseRef = useRef<Promise<string> | null>(null)
  const chatIdRef = useRef('')
  const sessionsRef = useRef<ChatSession[]>([])
  const historyRequestIdRef = useRef(0)
  const pendingScrollToBottomRef = useRef(false)
  const stickToBottomRef = useRef(true)
  const submitLockRef = useRef(false)
  const sendingRef = useRef(false)
  const isMountedRef = useRef(true)
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sessionRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastSendChatIdRef = useRef('')

  useEffect(() => {
    chatIdRef.current = chatId
  }, [chatId])

  useEffect(() => {
    sessionsRef.current = sessions
  }, [sessions])

  const scrollToBottom = useCallback((smooth = false) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = messageListRef.current
        if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
      })
    })
  }, [])

  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`
  }, [])

  const handleListScroll = useCallback(() => {
    const el = messageListRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const atBottom = distanceFromBottom < 80
    stickToBottomRef.current = atBottom
    setShowScrollToBottom(!atBottom && el.scrollHeight > el.clientHeight + 80)
  }, [])

  const getChatIdSuffix = (): string => {
    if (chatIdSuffixRef.current) return chatIdSuffixRef.current
    const generatedSuffix =
      crypto.randomUUID?.()?.replace(/-/g, '').slice(0, 8) ??
      Math.random().toString(36).slice(2, 10)
    chatIdSuffixRef.current = generatedSuffix || 'chat'
    return chatIdSuffixRef.current
  }

  const buildChatId = (username?: string): string =>
    `${username?.trim() || 'chat'}_${getChatIdSuffix()}`

  const ensureChatId = async (): Promise<string> => {
    const currentChatId = extractChatId(chatIdRef.current)
    if (currentChatId) return currentChatId

    if (chatIdInitPromiseRef.current) return chatIdInitPromiseRef.current

    const fallbackChatId = buildChatId()
    if (!getAccessToken()) {
      if (isMountedRef.current) setChatId(fallbackChatId)
      return fallbackChatId
    }

    const initPromise = getMeAPI()
      .then((me) => buildChatId(me?.username))
      .catch(() => fallbackChatId)
      .then((nextChatId) => {
        if (isMountedRef.current) setChatId(nextChatId)
        return nextChatId
      })
      .finally(() => {
        chatIdInitPromiseRef.current = null
      })

    chatIdInitPromiseRef.current = initPromise
    return initPromise
  }

  const loadSessions = async (
    { silent = false, activeChatId }: { silent?: boolean; activeChatId?: string } = {}
  ) => {
    if (!silent) setSessionsLoading(true)
    try {
      const list = (await getChatSessionsAPI()) ?? []
      if (!isMountedRef.current) return
      setSessions(list)
      if (activeChatId) {
        const matchedId = findSessionIdByChatId(list, activeChatId)
        const currentChatMatches =
          extractChatId(chatIdRef.current) === extractChatId(activeChatId)
        setActiveSessionId((prev) => {
          const stillOnSameChat =
            currentChatMatches ||
            (prev != null && extractChatId(prev) === extractChatId(activeChatId))
          return stillOnSameChat ? (matchedId ?? prev) : prev
        })
      }
    } catch (error) {
      console.error(error)
    } finally {
      if (isMountedRef.current && !silent) setSessionsLoading(false)
    }
  }

  useEffect(() => {
    isMountedRef.current = true
    void loadSessions()

    return () => {
      isMountedRef.current = false
      abortRef.current?.abort()
      abortRef.current = null
      submitLockRef.current = false
      sendingRef.current = false
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current)
      if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current)
    }
  }, [])

  // If we open a session whose last saved turn is still awaiting the assistant's
  // reply (e.g. after a page refresh), poll until the detached task commits it to DB.
  useEffect(() => {
    if (!resumingReply || !activeSessionId) return
    const targetSessionId = activeSessionId
    let cancelled = false
    let attempts = 0

    const finishFromHistory = (history: ChatMessageDTO[]) => {
      const mapped = mapHistoryToMessages(targetSessionId, history)
      if (mapped.length === 0) {
        setMessages([createEmptyHistoryMessage()])
        return
      }
      if (stickToBottomRef.current) pendingScrollToBottomRef.current = true
      setMessages(mapped)
    }

    const timer = window.setInterval(() => {
      attempts += 1
      if (attempts > 60) {
        window.clearInterval(timer)
        if (!cancelled) {
          setResumingReply(false)
          getChatSessionMessagesAPI(targetSessionId)
            .then((h) => { if (!cancelled) finishFromHistory(h) })
            .catch(() => {})
        }
        return
      }
      getChatSessionMessagesAPI(targetSessionId)
        .then((history) => {
          if (cancelled) return
          const last = history[history.length - 1]
          if (last && last.role === 'assistant') {
            window.clearInterval(timer)
            stickToBottomRef.current = true
            finishFromHistory(history)
            // Pick up the LLM title committed alongside the reply.
            void loadSessions({ silent: true })
            setResumingReply(false)
          }
        })
        .catch(() => {
          // Transient network errors during polling are ignored until timeout.
        })
    }, 2000)

    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [resumingReply, activeSessionId])

  // Focus composer on desktop once the page settles.
  useEffect(() => {
    if (!window.matchMedia('(min-width: 768px)').matches) return
    const timer = window.setTimeout(() => textareaRef.current?.focus(), 400)
    return () => window.clearTimeout(timer)
  }, [])

  useEffect(() => {
    if (!pendingScrollToBottomRef.current || loadingHistory) return
    pendingScrollToBottomRef.current = false
    stickToBottomRef.current = true
    scrollToBottom()
  }, [messages, loadingHistory, scrollToBottom])

  useEffect(() => {
    if (!sending) resizeTextarea()
  }, [sending, resizeTextarea])

  const releaseSubmitLock = () => {
    submitLockRef.current = false
    sendingRef.current = false
    abortRef.current = null
  }

  const finishSending = () => {
    setSending(false)
    releaseSubmitLock()
  }

  const scheduleSessionsRefresh = (delayMs: number, activeChatId?: string) => {
    if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current)
    sessionRefreshTimerRef.current = setTimeout(() => {
      sessionRefreshTimerRef.current = null
      if (isMountedRef.current) void loadSessions({ silent: true, activeChatId })
    }, delayMs)
  }

  const handleSelectSession = async (session: ChatSession) => {
    setMobileHistoryOpen(false)
    // Clicking the already-active conversation must not abort its live stream.
    if (session.id === activeSessionId && !loadingHistory) return

    const wasSending = sendingRef.current
    abortRef.current?.abort()
    finishSending()
    setPendingSession(null)
    setResumingReply(false)
    if (wasSending) scheduleSessionsRefresh(4000)

    const requestId = historyRequestIdRef.current + 1
    historyRequestIdRef.current = requestId
    setActiveSessionId(session.id)
    setChatId(extractChatId(session.id))
    setMessages([])
    setShowScrollToBottom(false)
    setLoadingHistory(true)
    try {
      const history = await getChatSessionMessagesAPI(session.id)
      if (!isMountedRef.current || requestId !== historyRequestIdRef.current) return
      const historyMessages = mapHistoryToMessages(session.id, history)
      const stillGenerating =
        historyMessages.length > 0 &&
        historyMessages[historyMessages.length - 1].role === 'user'
      pendingScrollToBottomRef.current = historyMessages.length > 0
      stickToBottomRef.current = true
      setResumingReply(stillGenerating)
      setMessages(historyMessages.length > 0 ? historyMessages : [createEmptyHistoryMessage()])
    } catch (error) {
      if (!isMountedRef.current || requestId !== historyRequestIdRef.current) return
      pendingScrollToBottomRef.current = false
      const message =
        error instanceof Error
          ? error.message
          : 'Failed to load session messages. Please try again later.'
      toast.error(message)
      setMessages([createEmptyHistoryMessage()])
    } finally {
      if (isMountedRef.current && requestId === historyRequestIdRef.current) {
        setLoadingHistory(false)
      }
    }
  }

  const handleStartNewChat = () => {
    const wasSending = sendingRef.current
    abortRef.current?.abort()
    finishSending()
    if (wasSending) scheduleSessionsRefresh(5000)
    historyRequestIdRef.current += 1
    setActiveSessionId(null)
    setChatId('')
    chatIdRef.current = ''
    setPendingSession(null)
    setResumingReply(false)
    setInput('')
    setLoadingHistory(false)
    setShowScrollToBottom(false)
    setMessages([createWelcomeMessage()])
    chatIdSuffixRef.current = ''
    chatIdInitPromiseRef.current = null
    setMobileHistoryOpen(false)
    stickToBottomRef.current = true
    requestAnimationFrame(() => {
      const el = messageListRef.current
      if (el) el.scrollTop = 0
      resizeTextarea()
      if (window.matchMedia('(min-width: 768px)').matches) textareaRef.current?.focus()
    })
  }

  useEffect(() => {
    const dialog = deleteDialogRef.current
    if (!dialog) return
    if (sessionPendingDelete) {
      if (!dialog.open) dialog.showModal()
    } else if (dialog.open) {
      dialog.close()
    }
  }, [sessionPendingDelete])

  useEffect(() => {
    const dialog = mobileDrawerRef.current
    if (!dialog) return
    if (mobileHistoryOpen) {
      if (!dialog.open) dialog.showModal()
    } else if (dialog.open) {
      dialog.close()
    }
  }, [mobileHistoryOpen])

  const requestDeleteSession = (session: ChatSession) => {
    if (deletingSessionId) return
    setSessionPendingDelete(session)
  }

  const confirmDeleteSession = async () => {
    const session = sessionPendingDelete
    if (!session || deletingSessionId) return
    setSessionPendingDelete(null)
    setDeletingSessionId(session.id)
    try {
      await deleteChatSessionAPI(session.id)
      if (!isMountedRef.current) return
      setSessions((prev) => prev.filter((s) => s.id !== session.id))
      if (activeSessionId === session.id) handleStartNewChat()
      toast.success('Conversation deleted')
    } catch (error) {
      if (!isMountedRef.current) return
      const message = error instanceof Error ? error.message : 'Failed to delete conversation.'
      toast.error(message)
    } finally {
      if (isMountedRef.current) setDeletingSessionId(null)
    }
  }

  const handleStopGeneration = () => {
    abortRef.current?.abort()
    setMessages((prev) => {
      const last = prev[prev.length - 1]
      if (last && last.role === 'assistant') {
        return prev.map((m, i) =>
          i === prev.length - 1 ? { ...m, stopped: true } : m
        )
      }
      return prev
    })
    finishSending()
    const stoppedChatId = lastSendChatIdRef.current || chatIdRef.current
    // Explicit Stop (unlike refresh/switching) cancels generation on the server,
    // which commits the partial reply and still finishes generating the title.
    if (stoppedChatId) void cancelChatAPI(stoppedChatId)
    scheduleSessionsRefresh(4500, stoppedChatId || undefined)
  }

  const handleCopyMessage = async (message: Message) => {
    if (!message.content) return
    try {
      await navigator.clipboard.writeText(message.content)
      setCopiedMessageId(message.id)
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current)
      copyResetTimerRef.current = setTimeout(() => {
        if (isMountedRef.current) setCopiedMessageId(null)
      }, 2000)
    } catch {
      toast.error('Could not copy to clipboard')
    }
  }

  const sendMessage = async (rawText: string) => {
    const text = rawText.trim()
    if (
      !text ||
      sendingRef.current ||
      submitLockRef.current ||
      loadingHistory
    ) {
      return
    }

    submitLockRef.current = true
    sendingRef.current = true
    setSending(true)
    setResumingReply(false)
    stickToBottomRef.current = true
    setShowScrollToBottom(false)
    const controller = new AbortController()
    abortRef.current = controller

    const userMessage: Message = {
      id: `user-${Date.now()}`,
      role: 'user',
      content: text,
    }
    const assistantId = `assistant-${Date.now()}`
    const assistantMessage: Message = {
      id: assistantId,
      role: 'assistant',
      content: '',
    }

    setMessages((prev) => [
      ...prev.filter((m) => m.id !== 'welcome' && m.id !== 'history-empty'),
      userMessage,
      assistantMessage,
    ])
    setInput('')
    requestAnimationFrame(resizeTextarea)
    if (window.matchMedia('(min-width: 768px)').matches) {
      textareaRef.current?.focus()
    }

    let resolvedChatId = ''
    const clearPendingForThisChat = () => {
      setPendingSession((prev) => (prev?.chatId === resolvedChatId ? null : prev))
    }

    const rollbackOptimisticMessages = () => {
      setMessages((prev) =>
        prev.filter((m) => m.id !== userMessage.id && m.id !== assistantMessage.id)
      )
    }

    try {
      resolvedChatId = await ensureChatId()
    } catch {
      finishSending()
      return
    }
    if (controller.signal.aborted || !isMountedRef.current) {
      rollbackOptimisticMessages()
      if (abortRef.current === controller) finishSending()
      return
    }

    lastSendChatIdRef.current = resolvedChatId
    const alreadyInSidebar = sessionsRef.current.some(
      (s) => extractChatId(s.id) === extractChatId(resolvedChatId)
    )
    if (!alreadyInSidebar) {
      setPendingSession({ chatId: resolvedChatId, title: createFallbackTitle(text) })
    }

    try {
      const location = needsCurrentLocation(text)
        ? await getCurrentChatLocation(controller.signal)
        : undefined
      if (controller.signal.aborted || !isMountedRef.current) {
        rollbackOptimisticMessages()
        if (abortRef.current === controller) finishSending()
        clearPendingForThisChat()
        return
      }

      await chatStreamAPI({
        chat_id: resolvedChatId,
        message: text,
        location,
        signal: controller.signal,
        onTitle(title, sessionId) {
          if (controller.signal.aborted) return
          const targetId =
            sessionId ?? findSessionIdByChatId(sessionsRef.current, resolvedChatId)
          if (!targetId) return
          const nowIso = new Date().toISOString()
          setSessions((prev) => {
            if (prev.some((s) => s.id === targetId)) {
              return prev.map((s) => (s.id === targetId ? { ...s, title } : s))
            }
            return [
              { id: targetId, title, created_at: nowIso, updated_at: nowIso },
              ...prev,
            ]
          })
          clearPendingForThisChat()
          setActiveSessionId((prev) => {
            const stillOnSameChat =
              prev == null || extractChatId(prev) === extractChatId(resolvedChatId)
            return stillOnSameChat ? targetId : prev
          })
        },
        onMessage(chunk) {
          if (controller.signal.aborted) return
          const trimmed = chunk.trim()
          if (trimmed === '[DONE]' || trimmed === '"[DONE]"') return
          const part = parseStreamChunk(chunk)
          if (!part) return
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantId ? { ...m, content: m.content + part } : m))
          )
          if (stickToBottomRef.current && document.visibilityState === 'visible') {
            requestAnimationFrame(() => {
              const el = messageListRef.current
              if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight
            })
          }
        },
        onDone() {
          if (abortRef.current === controller) finishSending()
          if (controller.signal.aborted) return
          clearPendingForThisChat()
          void loadSessions({ silent: true, activeChatId: resolvedChatId })
        },
        onError(err) {
          if (abortRef.current === controller) finishSending()
          if (controller.signal.aborted || isAbortLikeError(err)) return
          clearPendingForThisChat()
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId ? { ...m, content: `[Request failed] ${err.message}` } : m
            )
          )
          toast.error(err.message)
          void loadSessions({ silent: true })
        },
      })
    } catch {
      // chatStreamAPI reports failures through onError; avoid duplicate toasts here.
    } finally {
      if (abortRef.current === controller) finishSending()
    }
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    void sendMessage(input)
  }

  const handleRetryMessage = (targetMessageId: string, question: string) => {
    if (sendingRef.current || submitLockRef.current) return
    setMessages((prev) => prev.filter((m) => m.id !== targetMessageId))
    void sendMessage(question)
  }

  const isFailedMessage = (content: string): boolean => content.startsWith('[Request failed]')
  const isAuthFailureDetail = (detail: string): boolean =>
    /please sign in|session expired.*sign in/i.test(detail)

  const renderSessionListItems = () => {
    const showPending =
      pendingSession &&
      !sessions.some(
        (s) => extractChatId(s.id) === extractChatId(pendingSession.chatId)
      )

    if (sessionsLoading && sessions.length === 0) {
      return (
        <ul className="space-y-1.5 px-3 py-3" aria-label="Loading conversations">
          {[0, 1, 2, 3].map((item) => (
            <li key={item} className="rounded-xl px-3 py-2.5">
              <div className="skeleton h-4 w-4/5 rounded" />
              <div className="skeleton mt-2 h-3 w-2/5 rounded" />
            </li>
          ))}
        </ul>
      )
    }

    if (sessions.length === 0 && !showPending) {
      return (
        <div className="mx-3 mt-2 rounded-xl border border-dashed border-slate-200 bg-slate-50/70 px-4 py-8 text-center">
          <p className="text-sm font-medium text-slate-700">No conversations yet</p>
          <p className="mt-1 text-xs leading-5 text-slate-500">
            Send a message and its title will appear here automatically.
          </p>
        </div>
      )
    }

    return (
      <ul className="space-y-1.5 px-3 py-3" aria-label="Conversation history">
        {showPending && pendingSession && (
          <li
            className="relative flex items-center rounded-xl bg-[#00A8E8]/10"
            aria-busy="true"
          >
            <span
              className="absolute inset-y-2.5 left-0 w-[3px] rounded-full bg-[#00A8E8]"
              aria-hidden
            />
            <div className="min-w-0 flex-1 px-3 py-2.5">
              <p className="truncate text-sm font-medium leading-5 text-[#003459]">
                {pendingSession.title}
              </p>
              <p className="mt-0.5 flex items-center gap-1.5 whitespace-nowrap text-[11px] leading-4 text-[#007EA7]">
                <span
                  className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#00A8E8]"
                  aria-hidden
                />
                Generating title…
              </p>
            </div>
          </li>
        )}

        {sessions.map((session) => {
          const isActive = activeSessionId === session.id
          const title = sessionDisplayTitle(session)
          const timeLabel = formatSessionTimestamp(session.updated_at || session.created_at)
          return (
            <li
              key={session.id}
              className={`group relative flex items-center rounded-xl transition-colors duration-150 ${
                isActive ? 'bg-[#00A8E8]/10' : 'hover:bg-slate-100'
              }`}
            >
              {isActive && (
                <span
                  className="absolute inset-y-2.5 left-0 w-[3px] rounded-full bg-[#00A8E8]"
                  aria-hidden
                />
              )}
              <button
                type="button"
                onClick={() => void handleSelectSession(session)}
                aria-current={isActive ? 'true' : undefined}
                title={title}
                className="min-w-0 flex-1 cursor-pointer rounded-xl px-3 py-2.5 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[#007EA7]"
              >
                <span
                  className={`block truncate text-sm font-medium leading-5 ${
                    isActive ? 'text-[#003459]' : 'text-slate-700'
                  }`}
                >
                  {title}
                </span>
                <span className="mt-0.5 block whitespace-nowrap text-[11px] leading-4 text-slate-500">
                  {isActive && timeLabel ? `Active · ${timeLabel}` : isActive ? 'Active' : timeLabel || 'Saved'}
                </span>
              </button>
              <button
                type="button"
                aria-label={`Delete ${title}`}
                title="Delete conversation"
                onClick={() => requestDeleteSession(session)}
                disabled={deletingSessionId != null}
                className={`mr-1.5 inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-slate-400 transition-all duration-150 hover:bg-red-50 hover:text-red-600 focus-visible:outline-2 focus-visible:outline-[#007EA7] disabled:cursor-not-allowed disabled:opacity-40 ${
                  isActive
                    ? 'opacity-100'
                    : 'opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 md:focus-visible:opacity-100'
                }`}
              >
                {deletingSessionId === session.id ? (
                  <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden>
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path
                      className="opacity-75"
                      fill="currentColor"
                      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                    />
                  </svg>
                ) : (
                  <TrashIcon />
                )}
              </button>
            </li>
          )
        })}
      </ul>
    )
  }

  const activeSession = sessions.find((s) => s.id === activeSessionId)
  const headerTitle =
    (activeSession && sessionDisplayTitle(activeSession)) ||
    pendingSession?.title ||
    (activeSessionId ? 'Conversation' : 'New conversation')
  const headerSubtitle = loadingHistory
    ? 'Loading conversation…'
    : sending
      ? pendingSession
        ? 'Replying & generating title…'
        : 'Assistant is replying…'
      : activeSession
        ? 'Conversation saved automatically'
        : 'Ask about bike availability, stations, or cycling routes'

  const isWelcomeState =
    !loadingHistory &&
    messages.length === 1 &&
    messages[0]?.id === 'welcome'

  return (
    <section className="relative flex min-h-0 w-full flex-1 flex-col bg-[#F3F8FC] px-3 pt-[108px] pb-3 sm:px-6 sm:pt-[88px] sm:pb-4">
      <div
        className="pointer-events-none absolute inset-x-0 top-0 -z-0 h-48 bg-gradient-to-b from-[#00A8E8]/[0.06] to-transparent"
        aria-hidden
      />

      <div className="relative z-10 mx-auto flex min-h-0 w-full max-w-7xl flex-1 gap-4">
        {/* Desktop sidebar */}
        <aside className="hidden w-72 shrink-0 flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-[0_2px_12px_-4px_rgba(0,52,89,0.06)] md:flex">
          <div className="border-b border-slate-100 px-4 pt-4 pb-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-800">Conversations</h2>
              {sessions.length > 0 && (
                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-500">
                  {sessions.length}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={handleStartNewChat}
              className="mt-3 inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-[#007EA7] px-3 py-2 text-sm font-medium text-white shadow-sm transition-colors duration-150 hover:bg-[#003459] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#007EA7]"
            >
              <PlusIcon />
              New chat
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">{renderSessionListItems()}</div>
        </aside>

        {/* Main chat panel */}
        <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-[0_2px_12px_-4px_rgba(0,52,89,0.06)]">
          {/* Chat header */}
          <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-slate-100 bg-white px-3 sm:px-5">
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <button
                type="button"
                onClick={() => setMobileHistoryOpen(true)}
                aria-label="Open conversation history"
                className="inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-[#007EA7] md:hidden"
              >
                <svg className="h-4.5 w-4.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
                  <path d="M4 6h16M4 12h16M4 18h16" />
                </svg>
              </button>
              <span
                className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#00A8E8]/10 text-[#007EA7] sm:flex"
                aria-hidden
              >
                <BikeGlyph className="h-4.5 w-4.5" />
              </span>
              <div className="min-w-0 flex-1">
                <h1 className="truncate text-sm font-semibold text-slate-900" title={headerTitle}>
                  {headerTitle}
                </h1>
                <p className="truncate text-[11px] text-slate-500">{headerSubtitle}</p>
              </div>
            </div>

            <button
              type="button"
              onClick={handleStartNewChat}
              aria-label="Start a new chat"
              title="New chat"
              className="inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition-colors hover:bg-slate-50 hover:text-[#007EA7] focus-visible:outline-2 focus-visible:outline-[#007EA7] md:hidden"
            >
              <PlusIcon />
            </button>
          </header>

          {/* Messages */}
          <div
            ref={messageListRef}
            onScroll={handleListScroll}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
          >
            {isWelcomeState ? (
              <div className="mx-auto flex min-h-full w-full max-w-2xl flex-col justify-center px-4 py-8 sm:px-6">
                <div className="text-center">
                  <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-[#00A8E8] to-[#007EA7] text-white shadow-md shadow-[#007EA7]/20">
                    <BikeGlyph className="h-7 w-7" />
                  </div>
                  <h2 className="mt-5 text-xl font-bold tracking-tight text-slate-900 sm:text-2xl">
                    Where are you riding today?
                  </h2>
                  <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-slate-500">
                    I can check live Dublin Bikes availability near you, suggest routes,
                    and share practical cycling tips for the city.
                  </p>
                </div>

                <div className="mt-7 grid gap-2.5 sm:grid-cols-2">
                  {SUGGESTED_PROMPTS.map((suggestion) => (
                    <button
                      key={suggestion.label}
                      type="button"
                      onClick={() => void sendMessage(suggestion.prompt)}
                      disabled={sending || loadingHistory}
                      className="group flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200 bg-white p-3.5 text-left transition-colors duration-150 hover:border-[#00A8E8]/50 hover:bg-[#00A8E8]/[0.03] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#007EA7] disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#00A8E8]/10 text-[#007EA7] transition-colors group-hover:bg-[#007EA7] group-hover:text-white">
                        <SuggestionIcon name={suggestion.icon} className="h-4.5 w-4.5" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-semibold leading-5 text-slate-800">
                          {suggestion.label}
                        </span>
                        <span className="mt-1 block text-xs leading-5 text-slate-500">
                          {suggestion.description}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ) : loadingHistory ? (
              <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-6 sm:px-6" aria-busy="true" aria-label="Loading messages">
                {[0, 1, 2].map((i) => (
                  <div key={i} className={`flex ${i % 2 === 0 ? 'justify-start' : 'justify-end'}`}>
                    <div className={`skeleton h-20 rounded-2xl ${i % 2 === 0 ? 'w-3/4' : 'w-1/2'}`} />
                  </div>
                ))}
              </div>
            ) : (
              <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
                {messages.map((msg, index) => {
                  if (msg.id === 'history-empty') {
                    return (
                      <div
                        key={msg.id}
                        className="flex min-h-56 flex-col items-center justify-center py-10 text-center"
                      >
                        <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[#00A8E8]/10 text-[#007EA7]">
                          <BikeGlyph className="h-6 w-6" />
                        </div>
                        <p className="mt-3 text-sm font-semibold text-slate-800">
                          This conversation is empty
                        </p>
                        <p className="mt-1 text-xs text-slate-500">
                          Send a message below to start chatting.
                        </p>
                      </div>
                    )
                  }

                  if (msg.role === 'user') {
                    return (
                      <div key={msg.id} className="flex justify-end">
                        <div className="max-w-[86%] rounded-2xl rounded-br-md bg-[#007EA7] px-4 py-2.5 text-white shadow-sm sm:max-w-[75%]">
                          <p className="text-sm leading-6 whitespace-pre-wrap break-words">
                            {msg.content}
                          </p>
                        </div>
                      </div>
                    )
                  }

                  const isStreamingEmpty =
                    sending &&
                    msg.content === '' &&
                    messages[messages.length - 1]?.id === msg.id
                  const isFailed = isFailedMessage(msg.content)
                  const failedDetail = isFailed
                    ? msg.content.replace(/^\[Request failed\]\s*/, '').trim()
                    : ''
                  const failedUserText = isFailed
                    ? getLastUserTextBefore(messages, index)
                    : ''
                  const failedAuth = isFailed && isAuthFailureDetail(failedDetail)

                  return (
                    <div key={msg.id} className="group/msg flex items-start gap-3">
                      <div
                        className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#00A8E8]/10 text-[#007EA7]"
                        aria-hidden
                      >
                        <BikeGlyph className="h-4 w-4" />
                      </div>

                      <div className="min-w-0 flex-1">
                        {isStreamingEmpty && !msg.stopped ? (
                          <div className="py-1.5">
                            <ChatThinkingIndicator />
                          </div>
                        ) : isFailed ? (
                          <div className="rounded-2xl border border-red-200 bg-red-50/80 px-4 py-3.5" role="alert">
                            <p className="text-sm font-semibold text-red-700">
                              Couldn&apos;t get a response
                            </p>
                            {failedDetail && (
                              <p className="mt-1 text-xs leading-5 text-red-600/90">{failedDetail}</p>
                            )}
                            {failedUserText && (
                              <div className="mt-3 flex flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => handleRetryMessage(msg.id, failedUserText)}
                                  className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-red-600"
                                >
                                  Try again
                                </button>
                                {failedAuth && (
                                  <button
                                    type="button"
                                    onClick={() => navigate('/login')}
                                    className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-red-300 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 transition-colors hover:bg-red-50 focus-visible:outline-2 focus-visible:outline-red-600"
                                  >
                                    Sign in to chat
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        ) : (
                          <>
                            {msg.content.trim() && <ChatMessageContent content={msg.content} />}
                            {msg.stopped && (
                              <div className="mt-2 flex flex-wrap items-center gap-2.5 text-xs text-slate-500">
                                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                                  Stopped
                                </span>
                                <span>Generation stopped</span>
                                {getLastUserTextBefore(messages, index) && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleRetryMessage(
                                        msg.id,
                                        getLastUserTextBefore(messages, index)
                                      )
                                    }
                                    className="cursor-pointer font-medium text-[#007EA7] underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-[#007EA7]"
                                  >
                                    Retry response
                                  </button>
                                )}
                              </div>
                            )}
                            {msg.content.trim() && (
                              <div className="mt-1 -ml-2 flex items-center transition-opacity duration-150 md:opacity-0 md:group-hover/msg:opacity-100 md:group-focus-within/msg:opacity-100">
                                <button
                                  type="button"
                                  onClick={() => void handleCopyMessage(msg)}
                                  className="inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-slate-500 transition-colors hover:bg-slate-100 hover:text-[#007EA7] focus-visible:outline-2 focus-visible:outline-[#007EA7]"
                                  aria-label={copiedMessageId === msg.id ? 'Copied' : 'Copy response'}
                                >
                                  {copiedMessageId === msg.id ? (
                                    <>
                                      <svg className="h-3.5 w-3.5 text-[#007EA7]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                                        <path d="M20 6 9 17l-5-5" />
                                      </svg>
                                      Copied
                                    </>
                                  ) : (
                                    <>
                                      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                                        <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
                                        <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
                                      </svg>
                                      Copy
                                    </>
                                  )}
                                </button>
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  )
                })}

                {resumingReply && !sending && (
                  <div className="flex items-start gap-3">
                    <div
                      className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#00A8E8]/10 text-[#007EA7]"
                      aria-hidden
                    >
                      <BikeGlyph className="h-4 w-4" />
                    </div>
                    <div className="space-y-1 py-1.5">
                      <ChatThinkingIndicator />
                      <p className="text-[11px] text-slate-400">
                        Reply is still generating in the background — it will appear here automatically.
                      </p>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Scroll-to-bottom button */}
          {showScrollToBottom && !loadingHistory && !isWelcomeState && (
            <button
              type="button"
              onClick={() => {
                stickToBottomRef.current = true
                setShowScrollToBottom(false)
                scrollToBottom(true)
              }}
              aria-label="Scroll to latest message"
              className="absolute bottom-28 left-1/2 z-10 inline-flex h-9 w-9 -translate-x-1/2 cursor-pointer items-center justify-center rounded-full border border-slate-200 bg-white text-[#007EA7] shadow-md transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-[#007EA7]"
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M12 5v14" />
                <path d="m19 12-7 7-7-7" />
              </svg>
            </button>
          )}

          {/* Composer */}
          <form
            onSubmit={handleSubmit}
            className="shrink-0 border-t border-slate-100 bg-white px-3 pt-3 pb-2.5 sm:px-5 sm:pb-3"
          >
            <div className="mx-auto max-w-3xl">
              <div className="flex items-end gap-2 rounded-2xl border border-slate-200 bg-white p-2 shadow-[0_2px_10px_rgba(0,52,89,0.04)] transition focus-within:border-[#00A8E8]/60 focus-within:ring-4 focus-within:ring-[#00A8E8]/10">
                <label htmlFor="chat-input" className="sr-only">
                  Message the Dublin Bikes assistant
                </label>
                <textarea
                  ref={textareaRef}
                  id="chat-input"
                  value={input}
                  maxLength={MAX_MESSAGE_LENGTH}
                  onChange={(e) => {
                    setInput(e.target.value)
                    resizeTextarea()
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      // 229 covers Safari's confirming-Enter keydown after compositionend.
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return
                      e.currentTarget.form?.requestSubmit()
                    }
                  }}
                  placeholder={
                    sending
                      ? 'Type your next message…'
                      : 'Ask about bikes, stations, or routes…'
                  }
                  disabled={loadingHistory}
                  rows={1}
                  className="max-h-40 min-h-[40px] flex-1 resize-none overflow-y-auto bg-transparent px-3 py-2 text-sm leading-6 text-slate-800 placeholder:text-slate-400 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                />
                {sending ? (
                  <button
                    type="button"
                    onClick={handleStopGeneration}
                    aria-label="Stop generating"
                    title="Stop generating"
                    className="inline-flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-slate-900 text-white transition-colors hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                  >
                    <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                      <rect x="6" y="6" width="12" height="12" rx="2" />
                    </svg>
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!input.trim() || loadingHistory}
                    aria-label="Send message"
                    title="Send message (Enter)"
                    className="inline-flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-[#007EA7] text-white shadow-sm transition-colors hover:bg-[#003459] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#007EA7] disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400 disabled:shadow-none"
                  >
                    <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M12 19V5" />
                      <path d="m5 12 7-7 7 7" />
                    </svg>
                  </button>
                )}
              </div>

              <div className="mt-2 flex items-center justify-between px-1 text-[11px] text-slate-400">
                <span className="hidden sm:inline">
                  Enter to send · Shift + Enter for a new line
                </span>
                <span className="sm:hidden">
                  {sending ? 'Generating response…' : 'Dublin Bikes Assistant'}
                </span>
                {input.length > MAX_MESSAGE_LENGTH - 400 && (
                  <span className="ml-auto tabular-nums">
                    {input.length}/{MAX_MESSAGE_LENGTH}
                  </span>
                )}
              </div>
            </div>
          </form>
        </div>
      </div>

      {/* Mobile history drawer (native dialog: Escape, focus trap, top layer) */}
      <dialog
        ref={mobileDrawerRef}
        aria-labelledby="mobile-history-title"
        onCancel={() => setMobileHistoryOpen(false)}
        onClose={() => setMobileHistoryOpen(false)}
        onClick={(e) => {
          if (e.target === e.currentTarget) setMobileHistoryOpen(false)
        }}
        className="fixed top-0 left-0 m-0 h-dvh max-h-none w-[min(85vw,20rem)] overflow-hidden rounded-none border-0 border-r border-slate-200 bg-white p-0 text-slate-900 shadow-2xl backdrop:bg-slate-900/40 backdrop:backdrop-blur-xs md:hidden"
      >
        <div className="flex h-full flex-col">
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3.5">
            <div className="flex items-center gap-2">
              <h2 id="mobile-history-title" className="text-sm font-semibold text-slate-800">
                Conversations
              </h2>
              {sessions.length > 0 && (
                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-500">
                  {sessions.length}
                </span>
              )}
            </div>
            <button
              type="button"
              aria-label="Close conversation history"
              onClick={() => setMobileHistoryOpen(false)}
              className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-[#007EA7]"
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </div>

          <div className="px-3 pt-3">
            <button
              type="button"
              onClick={handleStartNewChat}
              className="inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-[#007EA7] px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-[#003459] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#007EA7]"
            >
              <PlusIcon />
              New chat
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">{renderSessionListItems()}</div>
        </div>
      </dialog>

      {/* Delete confirmation */}
      <dialog
        ref={deleteDialogRef}
        aria-labelledby="delete-dialog-title"
        onCancel={() => setSessionPendingDelete(null)}
        onClose={() => setSessionPendingDelete(null)}
        onClick={(e) => {
          if (e.target === e.currentTarget) setSessionPendingDelete(null)
        }}
        className="fixed top-1/2 left-1/2 m-0 max-h-[calc(100dvh-2rem)] w-[min(calc(100vw-2rem),24rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-slate-200 bg-white p-0 text-slate-900 shadow-2xl backdrop:bg-slate-900/40 backdrop:backdrop-blur-xs"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void confirmDeleteSession()
          }}
          className="p-6"
        >
          <h2 id="delete-dialog-title" className="text-base font-semibold text-slate-900">
            Delete conversation?
          </h2>
          <p className="mt-2 text-sm leading-6 text-slate-500">
            {sessionPendingDelete
              ? `"${sessionDisplayTitle(sessionPendingDelete)}" will be permanently removed. This can't be undone.`
              : 'This conversation will be permanently removed.'}
          </p>
          <div className="mt-6 flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setSessionPendingDelete(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="destructive">
              Delete
            </Button>
          </div>
        </form>
      </dialog>
    </section>
  )
}
