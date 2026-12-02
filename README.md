# Askflow

一个包含流式问答界面的 React + FastAPI 示例项目。项目结构如下：

```text
askflow/
├── README.md
├── start.sh       # 启动前后端
├── restart.sh     # 重启前后端
├── frontend/   # React + Vite
└── backend/    # FastAPI
```

## 启动后端

首次运行时，在后端目录创建环境并安装依赖：

```bash
cd backend
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
cp -n .env.example .env
```

用 Bun 建立婚姻家庭法条索引：

```bash
cd frontend
bun install
bun run index:legal
```

索引按法条切分 `rag/` 下已登记的现行资料，结合本地中文向量检索和关键词检索；旧《婚姻法》解释保留作历史资料，不进入现行索引。默认模型为 [Xenova/bge-small-zh-v1.5](https://huggingface.co/Xenova/bge-small-zh-v1.5)，首次建立索引会下载约 24 MB 的量化模型文件。向量推理由 Transformers.js 和 ONNX Runtime 在本机运行。索引与模型缓存保存在 `backend/.rag-data/`，不提交到版本库。如果本机无法访问 Hugging Face，请将模型仓库中的 `config.json`、`tokenizer.json`、`tokenizer_config.json`、`vocab.txt`、`special_tokens_map.json` 和 `onnx/model_quantized.onnx` 下载到 `backend/.rag-data/models/Xenova/bge-small-zh-v1.5/`，再运行 Bun 索引命令。以后新增或更新法律 Markdown 时，先在 `rag/catalog.json` 登记来源、效力状态和施行日期，再重新运行索引命令。API 的索引状态可通过 `/api/rag/status` 查看。

然后打开 `backend/.env`，把 API Key 粘贴到 `DEEPSEEK_API_KEY=` 的等号右侧。**Key 的填写位置就是 `backend/.env` 里的 `DEEPSEEK_API_KEY=`。** 保存后重启后端使配置生效。`.env` 已加入 Git 忽略规则，不要把真实 Key 提交到代码仓库。

默认使用 `deepseek-flash` 并关闭思考模式以便更快输出；也可以在 `backend/.env` 中修改 `DEEPSEEK_MODEL`、`DEEPSEEK_BASE_URL` 或 `DEEPSEEK_THINKING`（`enabled` / `disabled`）。法条解析、向量生成和 SQLite 索引写入均由 Bun 完成；FastAPI 负责在线查询和回答。向量模型通过 Transformers.js 在本机运行，可用 `RAG_EMBEDDING_MODEL` 设置其他兼容模型；更换模型后需要重新建立索引。

完成依赖配置后，在项目根目录启动前后端：

```bash
./start.sh
```

重启前后端：

```bash
./restart.sh
```

脚本会检查 8000 和 5173 端口，只停止确认属于当前项目的服务；如果端口被其他程序占用，会提示并退出。后端和前端日志分别写入 `backend/logs/uvicorn.log` 和 `frontend/logs/vite.log`。

## 手动单独启动前端（调试用）

```bash
cd frontend
bun install
bun run dev -- --host 127.0.0.1
```

打开 `http://127.0.0.1:5173`。Vite 会把 `/api` 请求代理到 `http://127.0.0.1:8000`。婚姻家庭问题会先从本地索引中检索法条，再把检索到的条文和当前会话最近 20 条消息发送给 DeepSeek 生成带来源编号的回答；前端会展示引用条文、施行日期和官方来源链接。法条向量在本机计算，用户输入的问题及检索到的条文会随聊天请求发送到配置的 DeepSeek 服务。

接口配置参考：[DeepSeek Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/)、[模型与价格](https://api-docs.deepseek.com/quick_start/pricing/)。
