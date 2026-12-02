"""Local, article-aware retrieval for the legal Markdown corpus in ../rag."""

from __future__ import annotations

import json
import math
import os
import re
import shutil
import sqlite3
import subprocess
import threading
import unicodedata
import atexit
from pathlib import Path
from typing import Any

from dotenv import load_dotenv


PROJECT_ROOT = Path(__file__).resolve().parents[1]
load_dotenv(Path(__file__).resolve().parent / ".env")
INDEX_PATH = Path(os.getenv(
    "RAG_INDEX_PATH",
    str(Path(__file__).resolve().parent / ".rag-data" / "legal-index.sqlite3"),
)).expanduser()

EMBEDDING_MODEL = os.getenv("RAG_EMBEDDING_MODEL", "Xenova/bge-small-zh-v1.5").strip()
QUERY_INSTRUCTION = "为这个句子生成表示以用于检索相关文章："
FRONTEND_DIR = PROJECT_ROOT / "frontend"
EMBEDDER_SCRIPT = FRONTEND_DIR / "scripts" / "embed_worker.ts"
CHINESE_ARTICLE_QUERY_RE = re.compile(r"第\s*([零〇一二三四五六七八九十百千万]+)\s*条")
ARABIC_ARTICLE_QUERY_RE = re.compile(r"第\s*(\d{1,4})\s*条")
_MODEL: Any = None
_MODEL_LOCK = threading.Lock()


def _close_model() -> None:
    if _MODEL is not None:
        _MODEL.close()


atexit.register(_close_model)


class RagSetupError(RuntimeError):
    pass


class _EmbeddingWorker:
    def __init__(self) -> None:
        bun = shutil.which("bun") or str(Path.home() / ".bun" / "bin" / "bun")
        package_entry = FRONTEND_DIR / "node_modules" / "@huggingface" / "transformers" / "dist" / "transformers.node.mjs"
        if not Path(bun).is_file() and not shutil.which("bun"):
            raise RagSetupError("未找到 Bun。请安装 Bun 后重启后端。")
        if not EMBEDDER_SCRIPT.is_file() or not package_entry.is_file():
            raise RagSetupError("本地向量模型依赖未安装。请在 frontend 目录执行 bun install 后重启后端。")

        worker_env = os.environ.copy()
        worker_env["RAG_EMBEDDING_MODEL"] = EMBEDDING_MODEL
        worker_env["RAG_MODEL_CACHE"] = str(INDEX_PATH.parent / "models")
        try:
            self.process = subprocess.Popen(
                [bun, "run", str(EMBEDDER_SCRIPT)],
                cwd=FRONTEND_DIR,
                env=worker_env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=None,
                text=True,
                bufsize=1,
            )
        except OSError as error:
            raise RagSetupError(f"无法启动 Bun 向量推理进程：{error}") from error
        self.lock = threading.Lock()

    def embed(self, texts: list[str]) -> list[list[float]]:
        with self.lock:
            if self.process.poll() is not None:
                self.close()
                raise RagSetupError("Bun 向量推理进程已退出，请查看后端日志并重启服务。")
            try:
                assert self.process.stdin is not None
                assert self.process.stdout is not None
                self.process.stdin.write(json.dumps({"texts": texts}, ensure_ascii=False) + "\n")
                self.process.stdin.flush()
                line = self.process.stdout.readline()
                if not line:
                    raise RagSetupError("Bun 向量推理进程没有返回结果，请查看后端日志。")
                response = json.loads(line)
            except (BrokenPipeError, OSError, json.JSONDecodeError) as error:
                raise RagSetupError(f"Bun 向量推理通信失败：{error}") from error
            if response.get("error"):
                raise RagSetupError(response["error"])
            return [[float(value) for value in vector] for vector in response["vectors"]]

    def close(self) -> None:
        process = getattr(self, "process", None)
        if process is None or process.poll() is not None:
            return
        try:
            if process.stdin:
                process.stdin.write('{"shutdown":true}\n')
                process.stdin.flush()
            process.wait(timeout=3)
        except (OSError, subprocess.TimeoutExpired):
            process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()


def _load_model() -> Any:
    global _MODEL
    if _MODEL is not None:
        return _MODEL
    with _MODEL_LOCK:
        if _MODEL is not None:
            return _MODEL
        _MODEL = _EmbeddingWorker()
    return _MODEL


def embed_texts(texts: list[str], *, query: bool = False) -> list[list[float]]:
    model = _load_model()
    values = [f"{QUERY_INSTRUCTION}{text}" for text in texts] if query else texts
    return model.embed(values)


def _chinese_number(value: str) -> int | None:
    digits = {"零": 0, "〇": 0, "一": 1, "二": 2, "三": 3, "四": 4,
              "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
    units = {"十": 10, "百": 100, "千": 1000, "万": 10000}
    total = 0
    section = 0
    number = 0
    for char in value:
        if char in digits:
            number = digits[char]
        elif char in units:
            unit = units[char]
            if unit == 10000:
                section += number
                total += section * unit
                section = 0
                number = 0
            else:
                if number == 0:
                    number = 1
                section += number * unit
                number = 0
        else:
            return None
    return total + section + number


def _query_article_number(query: str) -> int | None:
    match = CHINESE_ARTICLE_QUERY_RE.search(query)
    if match:
        return _chinese_number(match.group(1))
    match = ARABIC_ARTICLE_QUERY_RE.search(query)
    return int(match.group(1)) if match else None


def _tokenize(text: str) -> list[str]:
    normalized = unicodedata.normalize("NFKC", text).lower()
    try:
        import jieba

        pieces = jieba.cut(normalized, HMM=False)
    except ImportError:
        # Character bigrams keep the sparse fallback usable before optional deps install.
        han = re.findall(r"[\u4e00-\u9fff]+", normalized)
        words = re.findall(r"[a-z0-9]+", normalized)
        pieces = words + [part[i:i + 2] for part in han for i in range(max(1, len(part) - 1))]
    return [piece.strip() for piece in pieces if piece and piece.strip() and not piece.isspace()]


def _bm25_scores(query_tokens: list[str], documents: list[list[str]]) -> list[float]:
    if not query_tokens or not documents:
        return [0.0] * len(documents)
    count = len(documents)
    average_length = sum(len(document) for document in documents) / max(count, 1)
    frequencies: list[dict[str, int]] = []
    document_frequency: dict[str, int] = {}
    for document in documents:
        frequency: dict[str, int] = {}
        for token in document:
            frequency[token] = frequency.get(token, 0) + 1
        frequencies.append(frequency)
        for token in frequency:
            document_frequency[token] = document_frequency.get(token, 0) + 1

    k1, b = 1.5, 0.75
    scores: list[float] = []
    for document, frequency in zip(documents, frequencies):
        score = 0.0
        length_factor = k1 * (1 - b + b * len(document) / max(average_length, 1))
        for token in query_tokens:
            term_frequency = frequency.get(token, 0)
            if not term_frequency:
                continue
            doc_frequency = document_frequency[token]
            inverse_frequency = math.log(1 + (count - doc_frequency + 0.5) / (doc_frequency + 0.5))
            score += inverse_frequency * (term_frequency * (k1 + 1)) / (term_frequency + length_factor)
        scores.append(score)
    return scores


def index_status() -> dict[str, Any]:
    if not INDEX_PATH.is_file():
        return {
            "indexed": False,
            "active_source_count": 0,
            "chunk_count": 0,
            "embedding_model": EMBEDDING_MODEL,
            "message": "尚未建立法条索引。请在 frontend 目录运行 bun run index:legal。",
        }
    try:
        with sqlite3.connect(INDEX_PATH) as connection:
            rows = dict(connection.execute("SELECT key, value FROM index_meta").fetchall())
        model_name = json.loads(rows["embedding_model"])
        return {
            "indexed": True,
            "active_source_count": json.loads(rows["active_source_count"]),
            "chunk_count": json.loads(rows["chunk_count"]),
            "embedding_model": model_name,
            "model_matches_config": model_name == EMBEDDING_MODEL,
            "indexed_at": json.loads(rows["indexed_at"]),
        }
    except (sqlite3.Error, KeyError, json.JSONDecodeError):
        return {
            "indexed": False,
            "active_source_count": 0,
            "chunk_count": 0,
            "embedding_model": EMBEDDING_MODEL,
            "message": "法条索引不可读取，请在 frontend 目录运行 bun run index:legal。",
        }


def retrieve(query: str, *, limit: int = 5) -> list[dict[str, Any]]:
    status = index_status()
    if not status.get("indexed"):
        raise RagSetupError(status.get("message", "法条索引尚未建立。"))
    if not status.get("model_matches_config"):
        raise RagSetupError("向量模型配置已改变，请在 frontend 目录运行 bun run index:legal 建立索引。")

    with sqlite3.connect(INDEX_PATH) as connection:
        connection.row_factory = sqlite3.Row
        rows = [dict(row) for row in connection.execute("SELECT * FROM chunks").fetchall()]
    if not rows:
        return []

    query_vector = embed_texts([query], query=True)[0]
    cosine_scores: list[float] = []
    for row in rows:
        vector = json.loads(row["embedding"])
        cosine_scores.append(sum(left * right for left, right in zip(query_vector, vector)))

    query_tokens = _tokenize(query)
    document_tokens = [json.loads(row["tokens"]) for row in rows]
    keyword_scores = _bm25_scores(query_tokens, document_tokens)
    vector_ranking = sorted(range(len(rows)), key=lambda i: cosine_scores[i], reverse=True)
    keyword_ranking = sorted(
        (i for i, score in enumerate(keyword_scores) if score > 0),
        key=lambda i: keyword_scores[i],
        reverse=True,
    )

    fused: dict[int, float] = {}
    for ranking in (vector_ranking[:20], keyword_ranking[:20]):
        for rank, index in enumerate(ranking, start=1):
            fused[index] = fused.get(index, 0.0) + 1 / (60 + rank)

    exact_article = _query_article_number(query)
    exact_matches = [i for i, row in enumerate(rows) if exact_article and row["article_number"] == exact_article]
    if not exact_matches:
        minimum_cosine = float(os.getenv("RAG_MIN_COSINE", "0.34"))
        has_keyword_match = any(score > 0 for score in keyword_scores)
        if not has_keyword_match and max(cosine_scores) < minimum_cosine:
            return []

    ordered = sorted(fused, key=lambda i: fused[i], reverse=True)
    if exact_matches:
        ordered = exact_matches + [i for i in ordered if i not in exact_matches]

    results: list[dict[str, Any]] = []
    for index in ordered[:limit]:
        row = rows[index]
        citation_id = f"S{len(results) + 1}"
        results.append({
            "citation_id": citation_id,
            "source_id": row["source_id"],
            "title": row["title"],
            "issuer": row["issuer"],
            "document_type": row["document_type"],
            "document_number": row["document_number"],
            "article": row["article"],
            "chapter": row["chapter"],
            "effective_from": row["effective_from"],
            "source_url": row["source_url"],
            "text": row["article_text"],
            "similarity": round(cosine_scores[index], 4),
        })
    return results
