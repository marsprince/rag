import { useEffect, useRef, useState } from 'react'
import {
  ArrowDown, ArrowUp, AudioLines, Check, ChevronDown, CircleHelp,
  Command, Copy, FileText, Globe2, History, Menu, MessageSquare,
  MoreHorizontal, Plus, Search, Settings2, Sparkles, ThumbsDown,
  ThumbsUp, WandSparkles, X,
} from 'lucide-react'

const starters = [
  { icon: FileText, title: '夫妻共同债务', prompt: '婚后一方单独借的钱，什么情况下属于夫妻共同债务？' },
  { icon: WandSparkles, title: '离婚财产分割', prompt: '离婚时夫妻共同财产一般怎么处理？' },
  { icon: Globe2, title: '彩礼返还', prompt: '哪些情况下可以请求返还彩礼？' },
]

const historyItems = [
  { label: '今天', items: ['如何做好时间管理', '周末旅行计划建议'] },
  { label: '昨天', items: ['写一封项目进度邮件', '健康早餐搭配推荐'] },
]

function App() {
  const [messages, setMessages] = useState([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [copied, setCopied] = useState(null)
  const [error, setError] = useState('')
  const endRef = useRef(null)
  const inputRef = useRef(null)

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' })
  }, [messages, busy])

  async function sendMessage(value = input) {
    const question = value.trim()
    if (!question || busy) return
    const userMessage = { id: crypto.randomUUID(), role: 'user', content: question }
    const assistantMessage = { id: crypto.randomUUID(), role: 'assistant', content: '', sources: [], streaming: true }
    setMessages((current) => [...current, userMessage, assistantMessage])
    setInput('')
    setBusy(true)
    setError('')

    try {
      const response = await fetch('/api/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: [...messages, userMessage]
            .filter((item) => item.role === 'user' || item.role === 'assistant')
            .slice(-20)
            .map(({ role, content }) => ({ role, content })),
        }),
      })
      if (!response.ok) {
        let message = '暂时无法连接到服务，请确认 FastAPI 后端已经启动。'
        try {
          const details = await response.json()
          if (details.detail) message = details.detail
        } catch {
          // Keep the readable fallback for non-JSON proxy errors.
        }
        throw new Error(message)
      }
      if (!response.body) throw new Error('服务没有返回可读取的回答，请稍后重试。')
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      while (true) {
        const { value: chunk, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(chunk, { stream: true })
        const events = buffer.split('\n\n')
        buffer = events.pop() ?? ''
        for (const event of events) {
          const line = event.split('\n').find((part) => part.startsWith('data:'))
          if (!line) continue
          const data = JSON.parse(line.slice(5).trim())
          if (data.error) throw new Error(data.error)
          if (data.sources) {
            setMessages((current) => current.map((item) => item.id === assistantMessage.id
              ? { ...item, sources: data.sources }
              : item))
          }
          if (data.done) continue
          if (typeof data.content !== 'string') continue
          setMessages((current) => current.map((item) => item.id === assistantMessage.id
            ? { ...item, content: item.content + data.content }
            : item))
        }
      }
      setMessages((current) => current.map((item) => item.id === assistantMessage.id ? { ...item, streaming: false } : item))
    } catch (err) {
      setError(err.message || '发送失败，请稍后重试。')
      setMessages((current) => current.filter((item) => item.id !== assistantMessage.id))
    } finally {
      setBusy(false)
      inputRef.current?.focus()
    }
  }

  function newChat() {
    setMessages([])
    setError('')
    setSidebarOpen(false)
    inputRef.current?.focus()
  }

  async function copyMessage(message) {
    await navigator.clipboard?.writeText(message.content)
    setCopied(message.id)
    window.setTimeout(() => setCopied(null), 1400)
  }

  const hasMessages = messages.length > 0

  return (
    <div className="app-shell">
      {sidebarOpen && <button className="mobile-scrim" aria-label="关闭侧边栏" onClick={() => setSidebarOpen(false)} />}
      <aside className={`sidebar ${sidebarOpen ? 'sidebar-open' : ''}`}>
        <div className="brand-row">
          <div className="brand-mark"><Sparkles size={19} strokeWidth={2.4} /></div>
          <span className="brand-name">askflow</span>
          <button className="icon-button sidebar-close" onClick={() => setSidebarOpen(false)} aria-label="关闭侧边栏"><X size={18} /></button>
        </div>
        <button className="new-chat" onClick={newChat}><Plus size={17} strokeWidth={2.4} /><span>开启新对话</span><span className="shortcut"><Command size={11} /> K</span></button>
        <div className="sidebar-nav">
          <button className="nav-link active"><MessageSquare size={17} /><span>对话</span></button>
          <button className="nav-link"><Search size={17} /><span>探索</span></button>
        </div>
        <div className="history-area">
          <div className="section-heading"><span>最近对话</span><button className="icon-button tiny" aria-label="更多"><MoreHorizontal size={18} /></button></div>
          {historyItems.map((group) => <div className="history-group" key={group.label}>
            <div className="history-date">{group.label}</div>
            {group.items.map((item) => <button className="history-item" key={item} onClick={newChat}><MessageSquare size={14} /><span>{item}</span></button>)}
          </div>)}
        </div>
        <div className="sidebar-bottom">
          <div className="upgrade-card">
            <div className="upgrade-icon"><Sparkles size={15} /></div>
            <div><strong>解锁更多可能</strong><span>探索 Askflow 的完整体验</span></div>
            <button aria-label="了解更多"><ArrowUp size={15} /></button>
          </div>
          <button className="profile-row"><div className="avatar">林</div><div className="profile-copy"><strong>林同学</strong><span>个人空间</span></div><MoreHorizontal size={19} /></button>
        </div>
      </aside>

      <main className="main-panel">
        <header className="topbar">
          <button className="icon-button menu-button" aria-label="打开侧边栏" onClick={() => setSidebarOpen(true)}><Menu size={20} /></button>
          <div className="model-picker"><div className="model-dot"><Sparkles size={13} /></div><span>Askflow AI</span><span className="model-version">标准版</span><ChevronDown size={15} /></div>
          <div className="topbar-actions">
            <button className="icon-button top-help" aria-label="帮助"><CircleHelp size={18} /></button>
            <button className="share-button" onClick={() => navigator.clipboard?.writeText(window.location.href)}><ArrowUp size={14} /> 分享</button>
          </div>
        </header>

        {!hasMessages ? <section className="welcome-view">
          <div className="welcome-content">
            <div className="welcome-orb"><div className="orb-core"><Sparkles size={29} strokeWidth={1.8} /></div><span className="orb-spark spark-one">✳</span><span className="orb-spark spark-two">✦</span><span className="orb-spark spark-three">✧</span></div>
            <div className="eyebrow"><span className="eyebrow-line" />婚姻家庭法律资料问答<span className="eyebrow-line" /></div>
            <h1>婚姻家庭<br /><span>法律问题</span></h1>
            <p className="welcome-description">根据已收录的法律和司法解释检索回答，并展示相关法条出处。</p>
            <div className="starter-grid">
              {starters.map(({ icon: Icon, title, prompt }) => <button className="starter-card" key={title} onClick={() => sendMessage(prompt)}><span className="starter-icon"><Icon size={17} /></span><span>{title}</span><ArrowUp size={14} className="starter-arrow" /></button>)}
            </div>
          </div>
          <div className="welcome-footer"><span><span className="status-dot" />回答附有检索到的法条来源</span><span className="footer-note">资料问答不替代律师意见</span></div>
        </section> : <section className="conversation-view">
          <div className="message-list">
            <div className="conversation-label"><History size={13} /> 新的对话</div>
            {messages.map((message) => <article className={`message message-${message.role}`} key={message.id}>
              {message.role === 'user' ? <><div className="user-bubble">{message.content}</div><div className="user-avatar">林</div></> : <>
                <div className="assistant-avatar"><Sparkles size={15} /></div>
                <div className="assistant-body"><div className="assistant-label">Askflow <span>·</span> 婚姻家庭法律资料问答</div><div className="assistant-text">{message.content}{message.streaming && <span className="typing-cursor" />}</div>
                  {message.sources?.length > 0 && <section className="citation-list" aria-label="引用法条">
                    <div className="citation-heading">检索依据</div>
                    {message.sources.map((source) => <details className="citation-item" key={source.citation_id}>
                      <summary><span className="citation-id">{source.citation_id}</span><strong>{source.title}</strong><span>{source.article}</span></summary>
                      <div className="citation-meta">{source.issuer}{source.effective_from ? ` · ${source.effective_from} 起施行` : ''}</div>
                      <div className="citation-text">{source.text}</div>
                      {source.source_url && <a className="citation-link" href={source.source_url} target="_blank" rel="noreferrer">查看官方来源</a>}
                    </details>)}
                  </section>}
                  {!message.streaming && <div className="message-tools"><button onClick={() => copyMessage(message)} aria-label="复制回答">{copied === message.id ? <Check size={14} /> : <Copy size={14} />}{copied === message.id && <span>已复制</span>}</button><button aria-label="赞同"><ThumbsUp size={14} /></button><button aria-label="不赞同"><ThumbsDown size={14} /></button><button aria-label="更多"><MoreHorizontal size={16} /></button></div>}
                </div>
              </>}
            </article>)}
            <div ref={endRef} />
          </div>
        </section>}

        <div className={`composer-dock ${hasMessages ? 'composer-in-conversation' : ''}`}>
          {error && <div className="error-message"><CircleHelp size={15} />{error}</div>}
          <form className="composer" onSubmit={(event) => { event.preventDefault(); sendMessage() }}>
            <textarea ref={inputRef} value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendMessage() } }} placeholder="发送消息，开启一场新对话…" rows={1} aria-label="输入你的问题" />
            <div className="composer-bottom"><div className="composer-tools"><button type="button" className="tool-button" title="更多选项"><Plus size={17} /></button><span className="tool-divider" /><button type="button" className="tool-button context-button"><Globe2 size={15} /><span>联网搜索</span><span className="toggle" /></button></div><div className="send-tools"><button type="button" className="tool-button voice-button" title="语音输入"><AudioLines size={17} /></button><button className={`send-button ${input.trim() ? 'send-ready' : ''}`} aria-label="发送消息" disabled={!input.trim() || busy}>{busy ? <span className="send-loading" /> : <ArrowUp size={17} strokeWidth={2.5} />}</button></div></div>
          </form>
          <div className="composer-disclaimer">回答依据已收录法条，请结合具体事实核实。<span>·</span><button>隐私设置 <Settings2 size={12} /></button></div>
        </div>
      </main>
    </div>
  )
}

export default App
