"""Dublin Bikes chat-service: LangChain + DeepSeek over FastAPI."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import threading
from contextlib import AbstractContextManager
from functools import lru_cache
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

from fastapi import FastAPI, HTTPException
from langchain_community.chat_message_histories import SQLChatMessageHistory
from langchain_core.messages import (
    AIMessage,
    BaseMessage,
    HumanMessage,
    SystemMessage,
    ToolMessage,
)
from langchain_openai import ChatOpenAI
from psycopg import Connection
from psycopg_pool import ConnectionPool
from pydantic import BaseModel, Field
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy import Engine, create_engine
from sse_starlette.sse import EventSourceResponse
from starlette.concurrency import run_in_threadpool

logger = logging.getLogger(__name__)

ROLE_MAP = {"human": "user", "ai": "assistant"}
MAX_TOOL_STEPS = 4
DB_POOL_MIN_SIZE = 1
DB_POOL_MAX_SIZE = 4
DB_POOL_MAX_IDLE_S = 300  # recycle idle conns before NAT/Supabase reaping
DB_POOL_CHECKOUT_TIMEOUT_S = 10  # fail a request fast instead of freezing 30s
ASSISTANT_GREETING = (
    "Hi! I'm your Dublin Bikes assistant. Ask me about bike sharing, stations, "
    "or sustainable mobility—or just say hello."
)
TOOL_CALLING_INSTRUCTIONS = (
    "Tool calling protocol: when you need to call a tool, do not emit "
    "user-facing content in that assistant turn; return only tool_calls. "
    "When you emit user-facing content, do not call tools in that same "
    "assistant turn. After receiving enough information from tools, answer "
    "the user with content and no tool_calls."
)
LOCATION_ATTACHED_INSTRUCTIONS = (
    "The user's current location is attached to this request: "
    "lat={lat}, lng={lng}{accuracy}. For questions about nearby or "
    "nearest stations, call get_nearest_station_availability; it already "
    "uses this attached location, so never say you cannot access the "
    "user's location."
)
LOCATION_MISSING_INSTRUCTIONS = (
    "No user location is attached to this request. If the user asks about "
    "nearby or nearest stations, ask them to enable location sharing in "
    "the app instead of guessing."
)
TITLE_SYSTEM_PROMPT = (
    "Your ONLY job is to write short topic titles for chat messages. NEVER answer "
    "the user's question and NEVER speak as an assistant. Match the exact language "
    "of the user's latest message: English input → English title, 中文输入 → 中文标题. "
    "Length: 3-8 words for English, or 6-18 characters for Chinese. Output ONLY the "
    "title text: no quotes, no markdown, no 'Title:' prefix, no trailing punctuation."
)
TITLE_FEWSHOT_EN: list[BaseMessage] = [
    HumanMessage(content="Find the nearest bike station to Trinity College"),
    AIMessage(content="Bikes near Trinity College"),
    HumanMessage(content="Suggest a scenic cycling route along the River Liffey"),
    AIMessage(content="Scenic cycling along River Liffey"),
]
TITLE_FEWSHOT_ZH: list[BaseMessage] = [
    HumanMessage(content="都柏林机场附近现在有哪些共享单车站点？"),
    AIMessage(content="都柏林机场周边单车点"),
    HumanMessage(content="帮我规划一条从圣三一学院到凤凰公园的骑行路线"),
    AIMessage(content="圣三一学院到凤凰公园骑行路线"),
]
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
TITLE_TIMEOUT_S = 20.0
TITLE_MAX_LEN = 80
_FALLBACK_TITLE_MAX_LEN = 40
_TITLE_PREFIX_RE = re.compile(r"^(?:title|标题)\s*[:：]\s*", re.IGNORECASE)
_ANSWER_LIKE_PREFIXES = (
    "i am ",
    "i'm ",
    "i'd ",
    "i will ",
    "i can ",
    "i can't ",
    "i cannot ",
    "i don't ",
    "sorry",
    "as an ai",
    "sure!",
    "sure,",
    "here is ",
    "here's ",
    "很抱歉",
    "抱歉",
    "对不起",
    "我无法",
    "我不能",
    "我没有",
    "当然可以",
)
_TRAILING_PUNCT = " .。,，、:：;；!?！？"

tools = [
    {
        "type": "function",
        "function": {
            "name": "get_nearest_station_availability",
            "description": (
                "Find the nearest Dublin Bikes station availability using the current "
                "request location. Use for nearby or closest station questions."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "limit": {
                        "type": "integer",
                        "description": "Number of nearest stations to return.",
                        "minimum": 1,
                        "maximum": 5,
                    }
                },
                "required": [],
                "additionalProperties": False,
            },
        },
    }
]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    chat_db_url: str | None = Field(default=None, validation_alias="CHAT_DB_URL")
    deepseek_api_key: str | None = Field(default=None, validation_alias="DEEPSEEK_API_KEY")
    deepseek_base_url: str = Field(
        default="https://api.deepseek.com",
        validation_alias="DEEPSEEK_BASE_URL",
    )
    deepseek_model: str = Field(default="deepseek-chat", validation_alias="DEEPSEEK_MODEL")

    @property
    def is_configured(self) -> bool:
        return bool(self.chat_db_url and self.deepseek_api_key)


@lru_cache
def get_settings() -> Settings:
    return Settings()


class GeoLocation(BaseModel):
    lat: float = Field(..., ge=-90, le=90)
    lng: float = Field(..., ge=-180, le=180)
    accuracy_m: float | None = Field(default=None, ge=0)


class ChatRequest(BaseModel):
    # user_id is forwarded by Spring after JWT auth; this service does not verify
    # session ownership — see README "Trust boundaries".
    session_id: str
    user_id: int
    message: str = Field(..., max_length=4000)
    location: GeoLocation | None = None


class TitleRequest(BaseModel):
    message: str = Field(..., max_length=4000)


class TitleReply(BaseModel):
    title: str


class CancelRequest(BaseModel):
    session_id: str = Field(..., max_length=64)


class CancelReply(BaseModel):
    cancelled: bool


class HealthReply(BaseModel):
    status: str
    configured: bool


class MessageItem(BaseModel):
    role: str
    content: str


app = FastAPI(title="dublin-bikes-chat-service", version="1.0.0")


def _require_runtime() -> Settings:
    settings = get_settings()
    if not settings.is_configured:
        raise HTTPException(
            status_code=503,
            detail="CHAT_DB_URL and DEEPSEEK_API_KEY must be set",
        )
    return settings


def _psycopg_conninfo(db_url: str) -> str:
    """Normalize CHAT_DB_URL for the libpq connection pool, not SQLAlchemy.

    LangChain accepts postgresql+psycopg://…; psycopg rejects the +driver suffix.
    Also repairs a bare ?sslmode query flag (no value), which Supabase URLs sometimes have.
    """
    parsed = urlparse(db_url)
    scheme = parsed.scheme.split("+", 1)[0]  # postgresql+psycopg -> postgresql
    query = parse_qsl(parsed.query, keep_blank_values=True)
    fixed_query: list[tuple[str, str]] = []
    for key, value in query:
        if key == "sslmode" and value == "":
            fixed_query.append((key, "require"))
        else:
            fixed_query.append((key, value))
    return urlunparse(parsed._replace(scheme=scheme, query=urlencode(fixed_query)))


_db_pool_lock = threading.Lock()
_db_pools: dict[str, ConnectionPool] = {}


def _db_pool(db_url: str) -> ConnectionPool:
    """Per-URL connection pool; double-checked lock because concurrent cold-start
    threads must not each construct (and leak) a ConnectionPool for the same URL."""
    conninfo = _psycopg_conninfo(db_url)
    pool = _db_pools.get(conninfo)
    if pool is None:
        with _db_pool_lock:
            pool = _db_pools.get(conninfo)
            if pool is None:
                pool = ConnectionPool(
                    conninfo=conninfo,
                    min_size=DB_POOL_MIN_SIZE,
                    max_size=DB_POOL_MAX_SIZE,
                    max_idle=DB_POOL_MAX_IDLE_S,
                    timeout=DB_POOL_CHECKOUT_TIMEOUT_S,
                    check=ConnectionPool.check_connection,
                    kwargs={"application_name": "chat-service"},
                    open=True,
                )
                _db_pools[conninfo] = pool
    return pool


def _db_connection(db_url: str) -> AbstractContextManager[Connection[Any]]:
    """Check out a pooled connection; single seam shared by all DB call sites."""
    return _db_pool(db_url).connection()


def _ensure_session_row(
    session_id: str,
    user_id: int,
    settings: Settings,
    initial_title: str | None = None,
) -> None:
    """Upsert sessions row so message_store FK (V2 migration) is satisfied.

    Spring normally owns this table; when testing chat-service directly (e.g. Postman),
    we still need a parent session row before LangChain writes to message_store.
    New rows get an immediate fallback title so the sidebar never shows 'Untitled'
    while the LLM title is still generating; existing titles are never overwritten.
    """
    with _db_connection(settings.chat_db_url) as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO sessions (id, user_id, title, created_at, updated_at)
                VALUES (%s, %s, %s, NOW() AT TIME ZONE 'UTC', NOW() AT TIME ZONE 'UTC')
                ON CONFLICT (id) DO UPDATE
                    SET title = COALESCE(sessions.title, EXCLUDED.title),
                        updated_at = NOW() AT TIME ZONE 'UTC'
                """,
                (session_id, user_id, initial_title),
            )
        # No explicit commit: pool.connection() commits on clean context exit.


@lru_cache(maxsize=4)
def _memory_engine(db_url: str) -> Engine:
    """Share one SQLAlchemy pool per DB URL instead of leaking a new pool per request."""
    return create_engine(db_url, pool_pre_ping=True)


def _memory(session_id: str, settings: Settings) -> SQLChatMessageHistory:
    assert settings.chat_db_url is not None
    return SQLChatMessageHistory(
        session_id=session_id,
        connection=_memory_engine(settings.chat_db_url),
    )


def _history_snapshot(mem: SQLChatMessageHistory) -> list[BaseMessage]:
    """Synchronous history read (SQLChatMessageHistory uses a sync SQLAlchemy
    engine); must only be called from a worker thread, not the event loop."""
    return list(mem.messages)


async def _load_history(mem: SQLChatMessageHistory) -> list[BaseMessage]:
    """Fetch conversation history without blocking the asyncio event loop."""
    return await run_in_threadpool(_history_snapshot, mem)


async def _add_message(mem: SQLChatMessageHistory, message: BaseMessage) -> None:
    """Persist one history message without blocking the asyncio event loop."""
    await run_in_threadpool(mem.add_message, message)


@lru_cache  # API key rotation requires container restart (cached client holds old key).
def _llm(streaming: bool) -> ChatOpenAI:
    settings = _require_runtime()
    return ChatOpenAI(
        model=settings.deepseek_model,
        api_key=settings.deepseek_api_key,
        base_url=settings.deepseek_base_url,
        streaming=streaming,
        temperature=0.7 if streaming else 0.2,
    )


def _map_messages(messages: list[Any]) -> list[MessageItem]:
    items: list[MessageItem] = []
    for message in messages:
        role = ROLE_MAP.get(getattr(message, "type", ""), getattr(message, "type", "unknown"))
        content = getattr(message, "content", "")
        if isinstance(content, list):
            content = json.dumps(content)
        items.append(MessageItem(role=role, content=str(content)))
    return items


def get_nearest_station_availability(
    req: ChatRequest,
    settings: Settings,
    limit: int = 3,
) -> dict[str, Any]:
    if req.location is None:
        return {
            "error": "location_required",
            "message": "Ask the user to share their current location before answering.",
        }

    try:
        normalized_limit = max(1, min(int(limit), 5))
    except (TypeError, ValueError):
        normalized_limit = 3

    query = """
        SELECT
            s.number,
            s.name,
            s.address,
            s.latitude,
            s.longitude,
            -- Haversine formula; 6371000 = Earth mean radius in metres.
            ROUND(
                2 * 6371000 * ASIN(
                    SQRT(
                        LEAST(
                            1.0,
                            POWER(SIN(RADIANS(s.latitude - %(lat)s) / 2), 2)
                            + COS(RADIANS(%(lat)s)) * COS(RADIANS(s.latitude))
                              * POWER(SIN(RADIANS(s.longitude - %(lng)s) / 2), 2)
                        )
                    )
                )
            )::int AS distance_m,
            s.bike_stands,
            latest.available_bikes,
            latest.available_bike_stands,
            latest.status,
            latest."timestamp",
            latest.requested_at
        FROM station s
        CROSS JOIN LATERAL (
            SELECT
                a.available_bikes,
                a.available_bike_stands,
                a.status,
                a."timestamp",
                a.requested_at
            FROM availability a
            WHERE a.number = s.number
            ORDER BY a."timestamp" DESC, a.id DESC
            LIMIT 1
        ) latest
        ORDER BY distance_m, s.number
        LIMIT %(limit)s
    """

    stations: list[dict[str, Any]] = []
    with _db_connection(settings.chat_db_url) as conn:
        with conn.cursor() as cur:
            cur.execute(
                query,
                {"lat": req.location.lat, "lng": req.location.lng, "limit": normalized_limit},
            )
            rows = cur.fetchall()

    for row in rows:
        (
            number,
            name,
            address,
            latitude,
            longitude,
            distance_m,
            bike_stands,
            available_bikes,
            available_bike_stands,
            status,
            timestamp,
            requested_at,
        ) = row
        stations.append(
            {
                "number": number,
                "name": name,
                "address": address,
                "latitude": float(latitude),
                "longitude": float(longitude),
                "distance_m": distance_m,
                "bike_stands": bike_stands,
                "available_bikes": available_bikes,
                "available_bike_stands": available_bike_stands,
                "status": status,
                "timestamp": timestamp.isoformat() if timestamp else None,
                "requested_at": requested_at.isoformat() if requested_at else None,
            }
        )

    if not stations:
        return {"error": "station_availability_unavailable", "stations": []}

    return {
        "location": {
            "lat": req.location.lat,
            "lng": req.location.lng,
            "accuracy_m": req.location.accuracy_m,
        },
        "stations": stations,
    }


tool_functions = {
    "get_nearest_station_availability": get_nearest_station_availability,
}


def _tool_message(tool_call: dict[str, Any], req: ChatRequest, settings: Settings) -> ToolMessage:
    name = tool_call.get("name")
    args = tool_call.get("args") or {}
    tool_call_id = tool_call.get("id") or name or "tool_call"
    try:
        result = tool_functions[name](req, settings, **args)
        print(f"[tool] done session_id={req.session_id} name={name}", flush=True)
    except Exception as exc:
        print(f"[tool] failed session_id={req.session_id} name={name}: {exc}", flush=True)
        logger.warning("tool %s failed: %s", name, exc)
        result = {"error": str(exc)}
    return ToolMessage(
        content=json.dumps(result),
        tool_call_id=tool_call_id,
        name=name or "unknown",
    )


def _location_system_message(location: GeoLocation | None) -> SystemMessage:
    if location is None:
        return SystemMessage(content=f"{TOOL_CALLING_INSTRUCTIONS}\n\n{LOCATION_MISSING_INSTRUCTIONS}")
    accuracy = (
        f" (accuracy ~{location.accuracy_m:.0f}m)"
        if location.accuracy_m is not None
        else ""
    )
    location_instructions = LOCATION_ATTACHED_INSTRUCTIONS.format(
        lat=f"{location.lat:.5f}", lng=f"{location.lng:.5f}", accuracy=accuracy
    )
    return SystemMessage(
        content=f"{TOOL_CALLING_INSTRUCTIONS}\n\n{location_instructions}"
    )


def _build_messages(
    req: ChatRequest, mem: SQLChatMessageHistory, pending: HumanMessage, history: list[BaseMessage] | None = None
) -> list[BaseMessage]:
    """Assemble the per-call prompt for the LLM.

    The leading SystemMessage carries request-scoped location context and must
    never be persisted to mem — history writes stay limited to the pending
    HumanMessage and the final AIMessage at the call sites.

    Pass ``history`` (pre-fetched off the event loop) to avoid touching the
    sync SQLAlchemy engine from the event loop; defaults to ``mem.messages``
    for direct callers.
    """
    if history is None:
        history = _history_snapshot(mem)
    return [
        _location_system_message(req.location),
        AIMessage(content=ASSISTANT_GREETING),
        *history,
        pending,
    ]


def _record_assistant_turn(messages: list[BaseMessage], assistant_message: Any) -> list[dict[str, Any]]:
    tool_calls = getattr(assistant_message, "tool_calls", None) or []
    messages.append(
        AIMessage(
            content=getattr(assistant_message, "content", ""),
            tool_calls=tool_calls,
        )
    )
    return tool_calls


async def _append_tool_messages(
    messages: list[BaseMessage],
    tool_calls: list[dict[str, Any]],
    req: ChatRequest,
    settings: Settings,
) -> bool:
    for tool_call in tool_calls:
        messages.append(await run_in_threadpool(_tool_message, tool_call, req, settings))
    return bool(tool_calls)


def _message_text(content: Any) -> str:
    """Extract plain text from str or OpenAI-style content-block lists."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for part in content:
            if isinstance(part, str):
                parts.append(part)
            elif isinstance(part, dict) and isinstance(part.get("text"), str):
                parts.append(part["text"])
        return "".join(parts)
    return ""


def _truncate_title(text: str, max_len: int) -> str:
    text = text.rstrip(_TRAILING_PUNCT)
    if len(text) <= max_len:
        return text
    prefix = text[:max_len]
    space = prefix.rfind(" ")
    # Break at a word boundary for space-separated scripts, else hard-cut (CJK).
    cut = prefix[:space] if space >= max_len // 2 else text[: max_len - 1]
    return cut.rstrip(_TRAILING_PUNCT) + "…"


def _fallback_title(message: str) -> str:
    compact = " ".join(message.split()).strip()
    if not compact:
        return "New conversation"
    return _truncate_title(compact, _FALLBACK_TITLE_MAX_LEN)


def _clean_title(raw: str, fallback_source: str) -> str:
    lines = [line.strip() for line in (raw or "").splitlines() if line.strip()]
    candidate = lines[0] if lines else ""
    candidate = _TITLE_PREFIX_RE.sub("", candidate)
    candidate = candidate.strip().lstrip("#").strip()
    candidate = candidate.strip("*_`\"'“”‘’").strip()
    candidate = " ".join(candidate.split()).strip(_TRAILING_PUNCT).strip("\"'“”‘’").strip()
    lowered = candidate.lower()
    if not candidate or lowered.startswith(_ANSWER_LIKE_PREFIXES):
        # Models occasionally answer the question instead of titling it; never
        # show an assistant refusal as the conversation title.
        return _fallback_title(fallback_source)
    return _truncate_title(candidate, TITLE_MAX_LEN)


def _generate_title_sync(message: str, settings: Settings) -> str:
    fallback = _fallback_title(message)
    try:
        out = _llm(streaming=False).invoke(
            [
                SystemMessage(content=TITLE_SYSTEM_PROMPT),
                *(TITLE_FEWSHOT_ZH if _CJK_RE.search(message) else TITLE_FEWSHOT_EN),
                HumanMessage(content=message[:1000]),
            ]
        )
        return _clean_title(_message_text(getattr(out, "content", "")), message)
    except Exception as exc:
        logger.warning("LLM title generation failed, using fallback title: %s", exc)
        return fallback


async def _generate_title_async(message: str, settings: Settings) -> str:
    fallback = _fallback_title(message)
    try:
        return await asyncio.wait_for(
            run_in_threadpool(_generate_title_sync, message, settings),
            timeout=TITLE_TIMEOUT_S,
        )
    except Exception as exc:
        logger.warning("title task failed or timed out, using fallback title: %s", exc)
        return fallback


def _save_session_title(
    session_id: str,
    title: str,
    settings: Settings,
    touch_updated_at: bool = True,
) -> None:
    set_clause = (
        "title = %(title)s, updated_at = NOW() AT TIME ZONE 'UTC'"
        if touch_updated_at
        else "title = %(title)s"
    )
    with _db_connection(settings.chat_db_url) as conn:
        with conn.cursor() as cur:
            cur.execute(
                f"""
                UPDATE sessions
                SET {set_clause}
                WHERE id = %(session_id)s
                """,
                {"title": title[:TITLE_MAX_LEN], "session_id": session_id},
            )


_background_title_tasks: set[asyncio.Task] = set()


async def _save_title_after_disconnect(
    title_task: asyncio.Task[str], session_id: str, settings: Settings
) -> None:
    """Keep generating/persisting the LLM title after the user stops or leaves."""
    try:
        title = await title_task
        await run_in_threadpool(
            _save_session_title, session_id, title, settings, False
        )
    except Exception as exc:
        logger.warning("failed to save title after disconnect for %s: %s", session_id, exc)


@app.get("/health", response_model=HealthReply)
def health() -> HealthReply:
    settings = get_settings()
    return HealthReply(status="ok", configured=settings.is_configured)


class _GenerationRun:
    """One server-side LLM run per session, independent of SSE connections."""

    def __init__(self) -> None:
        self.subscribers: set[asyncio.Queue[dict[str, str] | None]] = set()
        self.task: asyncio.Task[None] | None = None
        self.cancel_requested = False


_active_runs: dict[str, _GenerationRun] = {}


def _push_to_subscribers(run: _GenerationRun, item: dict[str, str] | None) -> None:
    for sub_q in list(run.subscribers):
        sub_q.put_nowait(item)


async def _run_generation(
    req: ChatRequest,
    settings: Settings,
    mem: SQLChatMessageHistory,
    pending: HumanMessage,
    run: _GenerationRun,
) -> None:
    """Execute a full turn to completion and persist to DB, even if every client
    disconnects. Only an explicit /chat/cancel stops this task."""
    chunks: list[str] = []
    persisted = False
    human_persisted = False
    title_emitted = False
    title_task = asyncio.create_task(_generate_title_async(req.message, settings))

    def push_event(payload: dict[str, Any]) -> None:
        _push_to_subscribers(run, {"data": json.dumps(payload, ensure_ascii=False)})

    async def emit_title_if_ready(force: bool = False) -> None:
        nonlocal title_emitted
        if title_emitted or (not force and not title_task.done()):
            return
        title = await title_task
        title_emitted = True
        try:
            await run_in_threadpool(_save_session_title, req.session_id, title, settings)
        except Exception as exc:
            logger.warning("failed to persist title for %s: %s", req.session_id, exc)
        push_event({"session_id": req.session_id, "title": title})

    try:
        # Persist the user's turn up-front so a refresh mid-reply already finds it
        # in history and can see the reply appear once generation finishes.
        history = await _load_history(mem)
        await _add_message(mem, pending)
        human_persisted = True
        messages = _build_messages(req, mem, pending, history)
        llm_with_tools = _llm(streaming=True).bind(tools=tools)
        has_tool_observation = False

        for _ in range(MAX_TOOL_STEPS):
            assistant_message = None
            buffer_round_output = req.location is not None and not has_tool_observation
            round_pieces: list[str] = []
            async for chunk in llm_with_tools.astream(messages):
                assistant_message = chunk if assistant_message is None else assistant_message + chunk
                piece = _message_text(chunk.content)
                if piece and buffer_round_output:
                    round_pieces.append(piece)
                elif piece:
                    chunks.append(piece)
                    push_event({"content": piece})
                await emit_title_if_ready()

            if assistant_message is None:
                break

            tool_calls = _record_assistant_turn(messages, assistant_message)
            if not tool_calls:
                for piece in round_pieces:
                    chunks.append(piece)
                    push_event({"content": piece})
                break
            has_tool_observation = (
                await _append_tool_messages(messages, tool_calls, req, settings)
                or has_tool_observation
            )

        await _add_message(mem, AIMessage(content="".join(chunks)))
        persisted = True
        # Full reply and title are in Postgres before [DONE].
        await emit_title_if_ready(force=True)
        _push_to_subscribers(run, {"data": "[DONE]"})
    except asyncio.CancelledError:
        # Reached ONLY via POST /chat/cancel (explicit Stop). Synchronous writes
        # below contain no awaits, so cancellation cannot interrupt the DB commit.
        logger.warning(
            "chat generation stopped by user (session_id=%s, partial_chars=%d)",
            req.session_id,
            sum(len(c) for c in chunks),
        )
        try:
            if not human_persisted:
                mem.add_message(pending)
                human_persisted = True
            if chunks and not persisted:
                mem.add_message(AIMessage(content="".join(chunks)))
                persisted = True
        except Exception:
            logger.exception("failed to persist stopped reply for %s", req.session_id)
        if not title_emitted and not title_task.done():
            bg_task = asyncio.create_task(
                _save_title_after_disconnect(title_task, req.session_id, settings)
            )
            _background_title_tasks.add(bg_task)
            bg_task.add_done_callback(_background_title_tasks.discard)
        _push_to_subscribers(run, {"data": "[DONE]"})
    except Exception:
        logger.exception("chat generation failed for session_id=%s", req.session_id)
    finally:
        if not title_task.done() and not run.cancel_requested:
            title_task.cancel()
        if _active_runs.get(req.session_id) is run:
            _active_runs.pop(req.session_id, None)
        # Sentinel tells live SSE consumers to close cleanly (even on producer error).
        _push_to_subscribers(run, None)


@app.post("/chat/stream")
async def chat_stream(req: ChatRequest) -> EventSourceResponse:
    settings = _require_runtime()
    run = _active_runs.get(req.session_id)
    if run is None or run.task is None or run.task.done():
        await run_in_threadpool(
            _ensure_session_row,
            req.session_id,
            req.user_id,
            settings,
            _fallback_title(req.message),
        )
        mem = await run_in_threadpool(_memory, req.session_id, settings)
        run = _GenerationRun()
        _active_runs[req.session_id] = run
        run.task = asyncio.create_task(
            _run_generation(req, settings, mem, HumanMessage(content=req.message), run)
        )

    q: asyncio.Queue[dict[str, str] | None] = asyncio.Queue()
    run.subscribers.add(q)

    async def event_generator():
        try:
            while True:
                item = await q.get()
                if item is None:
                    break
                yield item
        finally:
            # Disconnect / refresh / tab close ONLY unsubscribes this SSE consumer.
            # The generation task keeps running to completion in the background.
            run.subscribers.discard(q)

    return EventSourceResponse(event_generator())


@app.post("/chat/cancel", response_model=CancelReply)
async def cancel_chat(req: CancelRequest) -> CancelReply:
    run = _active_runs.get(req.session_id)
    if run is None or run.task is None or run.task.done() or run.cancel_requested:
        return CancelReply(cancelled=False)
    run.cancel_requested = True
    run.task.cancel()
    return CancelReply(cancelled=True)


@app.post("/chat/title", response_model=TitleReply)
def chat_title(req: TitleRequest) -> TitleReply:
    settings = _require_runtime()
    return TitleReply(title=_generate_title_sync(req.message, settings))


@app.get("/sessions/{session_id}/messages", response_model=list[MessageItem])
def session_messages(session_id: str) -> list[MessageItem]:
    settings = _require_runtime()
    return _map_messages(_memory(session_id, settings).messages)
