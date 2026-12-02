import json
import os
import asyncio
from pathlib import Path
from typing import AsyncIterator, Literal

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from openai import APIError, AsyncOpenAI
from pydantic import BaseModel, Field

from legal_rag import RagSetupError, index_status, retrieve

load_dotenv(Path(__file__).with_name(".env"))

DEEPSEEK_API_KEY = os.getenv("DEEPSEEK_API_KEY", "").strip()
DEEPSEEK_BASE_URL = os.getenv("DEEPSEEK_BASE_URL", "https://api.deepseek.com").strip()
DEEPSEEK_MODEL = os.getenv("DEEPSEEK_MODEL", "deepseek-flash").strip()
DEEPSEEK_THINKING = os.getenv("DEEPSEEK_THINKING", "disabled").strip().lower()

app = FastAPI(title="Askflow API", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class ChatMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=4000)


class ChatRequest(BaseModel):
    messages: list[ChatMessage] = Field(min_length=1, max_length=20)


def encode_event(payload: dict[str, object]) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


@app.get("/api/health")
async def health() -> dict[str, object]:
    return {
        "status": "ok",
        "service": "askflow-api",
        "deepseek_configured": bool(DEEPSEEK_API_KEY),
        "rag_indexed": bool(index_status().get("indexed")),
    }


@app.get("/api/rag/status")
async def rag_status() -> dict[str, object]:
    return index_status()


@app.post("/api/chat/stream")
async def chat_stream(request: ChatRequest) -> StreamingResponse:
    if not DEEPSEEK_API_KEY:
        raise HTTPException(
            status_code=503,
            detail="尚未配置 DeepSeek API Key。请在 backend/.env 中填写 DEEPSEEK_API_KEY，然后重启后端。",
        )

    question = next(
        (message.content for message in reversed(request.messages) if message.role == "user"),
        "",
    ).strip()
    if not question:
        raise HTTPException(status_code=422, detail="请先输入一个婚姻家庭法律问题。")
    try:
        sources = await asyncio.to_thread(retrieve, question)
    except RagSetupError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error

    if sources:
        context = "\n\n".join(
            f"[{source['citation_id']}] {source['title']} {source['article']}"
            f"（施行日期：{source['effective_from']}）\n{source['text']}"
            for source in sources
        )
        system_message = {
            "role": "system",
            "content": (
                "你是中国婚姻家庭法律资料问答助手。只根据下方检索到的现行法条回答；"
                "不得用模型记忆补充未提供的法律规则，也不得编造条文或结论。"
                "回答使用通俗中文，凡是陈述法律规则都在句末引用对应来源编号，例如 [S1]。"
                "如果资料不足以判断具体结果，说明还缺哪些事实或法律依据，并明确表示无法仅凭当前资料确定。"
                "区分法律、行政法规和司法解释；不要把建议说成确定的裁判结果。"
                "\n\n检索资料：\n" + context
            ),
        }
        model_messages = [system_message, *[message.model_dump() for message in request.messages]]
    else:
        model_messages = []

    client = AsyncOpenAI(
        api_key=DEEPSEEK_API_KEY,
        base_url=DEEPSEEK_BASE_URL,
        timeout=90.0,
        max_retries=1,
    )

    async def events() -> AsyncIterator[str]:
        yield encode_event({"sources": sources})
        if not sources:
            yield encode_event({
                "content": "我在当前收录的婚姻家庭法律资料中没有检索到足以支持回答的条文。可以补充具体问题，或确认相关法律文件已加入资料库。"
            })
            yield encode_event({"done": True})
            await client.close()
            return
        try:
            response = await client.chat.completions.create(
                model=DEEPSEEK_MODEL,
                messages=model_messages,
                stream=True,
                extra_body={"thinking": {"type": DEEPSEEK_THINKING}},
            )
            async for chunk in response:
                if not chunk.choices:
                    continue
                content = chunk.choices[0].delta.content
                if isinstance(content, str) and content:
                    yield encode_event({"content": content})
            yield encode_event({"done": True})
        except APIError as error:
            status = f"（HTTP {error.status_code}）" if error.status_code else ""
            yield encode_event({
                "error": f"DeepSeek API 请求失败{status}。请检查 API Key、模型名称和账户额度。"
            })
        except Exception:
            yield encode_event({"error": "连接 DeepSeek 失败，请检查网络和后端配置后重试。"})
        finally:
            await client.close()

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
