const endpoint = new URL(import.meta.url).pathname.replace(/\/panel\.mjs$/, '')
const button = document.createElement('button')
button.type = 'button'
button.hidden = true
button.textContent = 'DSH 更新'
button.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:9990;padding:9px 14px;border:1px solid #90a8d1;border-radius:8px;background:#eaf2ff;color:#203859;cursor:pointer'
document.body.append(button)

const dialog = document.createElement('dialog')
dialog.setAttribute('aria-labelledby', 'local-dsh-upgrade-title')
dialog.style.cssText = 'width:min(42rem,calc(100% - 32px));max-height:80dvh;box-sizing:border-box;padding:24px;border:1px solid #9dafc9;border-radius:12px;background:Canvas;color:CanvasText;font:inherit;overscroll-behavior:contain'
document.body.append(dialog)

let previous = ''
let pending = false
let reconnect = false
let failures = 0
let reviewedId
let displayedId

function element(tag, text, parent = dialog) {
  const node = document.createElement(tag)
  node.textContent = text
  parent.append(node)
  return node
}

async function submit(id, action, fields = {}) {
  const response = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, action, ...fields }),
  })
  if (!response.ok) throw new Error('请求未被接受')
}

function display(state) {
  if (state.phase === 'waiting' || state.phase === 'restarting') reconnect = true
  if (state.phase === 'done' && reconnect) {
    location.reload()
    return
  }
  const visible = ['review', 'merging', 'building', 'cutover-review', 'waiting', 'restarting', 'error', 'done'].includes(state.phase)
  button.hidden = !visible
  const signature = JSON.stringify(state)
  if (!visible || signature === previous) return
  previous = signature
  const sameReview = state.phase === 'review' && state.id === displayedId
  const checked = new Set(sameReview ? [...dialog.querySelectorAll('input:checked')].map(input => input.value) : [])
  const scrollTop = sameReview ? dialog.scrollTop : 0
  const notesTop = sameReview ? dialog.querySelector('pre')?.scrollTop ?? 0 : 0
  if (!sameReview) pending = false
  displayedId = state.id
  dialog.replaceChildren()
  const headline = state.tag ? `更新到 ${state.tag.replace(/^dsh-v/, '')}` : 'DSH 更新'
  element('h2', headline).id = 'local-dsh-upgrade-title'
  const status = {
    merging: state.question ? 'Agent 需要你决定如何处理冲突。' : 'dsh Agent 正在处理候选合并。',
    building: '合并完成，正在构建和试启动候选版本。',
    waiting: '候选版本已验证。当前会话结束后会自动重启。',
    restarting: '正在重启，稍候会重新连接。',
    done: '新版已启动。',
  }[state.phase]
  if (status) element('p', status).setAttribute('role', 'status')
  if (state.detail && state.phase !== 'review') {
    const detail = element('p', state.detail)
    detail.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere'
  }
  if (state.phase === 'review') {
    const release = element('section', '')
    element('h3', '官方发布说明', release)
    const notes = element('pre', state.description || '此版本的官方发布说明为空。', release)
    notes.tabIndex = 0
    notes.setAttribute('aria-label', '官方发布说明正文')
    notes.style.cssText = 'max-height:16rem;overflow:auto;margin:0 0 10px;padding:12px;border:1px solid #9dafc9;border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;line-height:1.55'
    notes.scrollTop = notesTop
    const link = element('a', '在 GitHub 查看完整发布记录', release)
    link.href = `https://github.com/deepseek-ai/deepseek-harness/releases/tag/${encodeURIComponent(state.tag)}`
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    const summarySection = element('section', '')
    summarySection.style.marginTop = '16px'
    if (state.summary) {
      element('h3', 'Agent 摘要', summarySection)
      const summary = element('p', state.summary, summarySection)
      summary.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.6'
    }
    const running = state.summaryStatus === 'running'
    if (state.description) {
      const summarize = element('button', state.summaryStatus === 'idle' ? '让 Agent 摘要' : running ? '正在生成摘要…' : '重新生成摘要', summarySection)
      summarize.type = 'button'
      summarize.disabled = running
      const feedback = element('span', state.summaryStatus === 'error' ? ' 摘要生成失败，可以重试。' : '', summarySection)
      feedback.setAttribute('role', 'status')
      summarize.onclick = async () => {
        summarize.disabled = true
        try {
          await submit(state.id, 'summarize')
          feedback.textContent = ' 已请求摘要。'
        } catch {
          summarize.disabled = false
          feedback.textContent = ' 摘要请求失败，请重试。'
        }
      }
    }
    if (state.preparing || state.detail) {
      const status = element('p', state.detail || '正在检查候选版本和可选插件…')
      status.setAttribute('role', 'status')
    }
    if (state.options.length) {
      const options = element('fieldset', '')
      options.style.cssText = 'margin:16px 0;display:grid;gap:6px;border:1px solid #9dafc9;border-radius:6px'
      element('legend', '随新版启用的可选插件', options)
      for (const item of state.options) {
        const label = element('label', '', options)
        const input = element('input', '', label)
        input.type = 'checkbox'
        input.value = item
        input.checked = checked.has(item)
        label.append(` ${item.replace(/^@deepseek-ai\/dsh-/, '')}`)
      }
    }
    const approve = element('button', '交给 Agent 合并')
    approve.type = 'button'
    approve.disabled = !state.approvalReady || pending
    approve.style.cssText = 'display:block;margin:16px 0 8px;padding:8px 12px;cursor:pointer'
    const feedback = element('p', '')
    feedback.setAttribute('role', 'status')
    approve.onclick = async () => {
      if (pending) return
      pending = true
      approve.disabled = true
      const selected = [...dialog.querySelectorAll('input:checked')].map(input => input.value)
      try {
        await submit(state.id, 'approve', { selected })
        feedback.textContent = '已确认，正在准备候选…'
      } catch {
        pending = false
        approve.disabled = false
        feedback.textContent = '更新请求未被接受，请重试。'
      }
    }
  }
  if (state.phase === 'merging' && state.question) {
    element('h3', '合并冲突 · ' + state.question.file)
    const question = element('p', state.question.text)
    question.style.whiteSpace = 'pre-wrap'
    const form = element('form', '')
    const label = element('label', '回复 dsh Agent', form)
    label.htmlFor = 'local-dsh-merge-answer'
    const answer = element('textarea', '', form)
    answer.id = label.htmlFor
    answer.rows = 4
    answer.required = true
    answer.maxLength = 4000
    answer.style.cssText = 'display:block;width:100%;box-sizing:border-box;margin:8px 0;font:inherit'
    const reply = element('button', '发送回复', form)
    const feedback = element('p', '', form)
    feedback.setAttribute('role', 'status')
    form.onsubmit = async event => {
      event.preventDefault()
      reply.disabled = true
      try {
        await submit(state.id, 'merge-answer', { questionId: state.question.id, answer: answer.value })
        feedback.textContent = '已发送给 Agent。'
      } catch {
        reply.disabled = false
        feedback.textContent = '回复未送达，请重试。'
      }
    }
  }
  if (state.phase === 'cutover-review') {
    element('h3', '审阅合并结果')
    element('p', `构建和试启动通过 · 候选提交 ${state.commit.slice(0, 12)}`)
    if (state.mergeSummary) {
      const summary = element('p', state.mergeSummary)
      summary.style.whiteSpace = 'pre-wrap'
    }
    element('p', '启用的可选插件：' + (state.selected.join('、') || '无新增选项'))
    element('h4', '相对官方发布版保留的改动')
    const files = element('pre', state.files || '候选与官方源码一致。')
    files.style.cssText = 'overflow:auto;max-height:10rem;white-space:pre-wrap;overflow-wrap:anywhere'
    if (state.patch) {
      const details = element('details', '')
      element('summary', '查看代码差异', details)
      const patch = element('pre', state.patch, details)
      patch.style.cssText = 'overflow:auto;max-height:20rem;white-space:pre-wrap'
    }
    if (state.truncated) element('p', '差异预览已截断。完整候选目录：' + state.checkout)
    const cutover = element('button', '确认切换并重启')
    cutover.type = 'button'
    const defer = element('button', '放弃本次切换')
    defer.type = 'button'
    const feedback = element('p', '')
    feedback.setAttribute('role', 'status')
    const choose = async action => {
      cutover.disabled = defer.disabled = true
      try { await submit(state.id, action) }
      catch {
        cutover.disabled = defer.disabled = false
        feedback.textContent = '操作未被接受，请重试。'
      }
    }
    cutover.onclick = () => { void choose('cutover') }
    defer.onclick = () => { void choose('defer') }
  }
  const dismiss = element('button', state.phase === 'review' ? '稍后' : '关闭')
  dismiss.type = 'button'
  dismiss.onclick = () => dialog.close()
  dialog.scrollTop = scrollTop
}

button.onclick = () => { if (!dialog.open) dialog.showModal() }

async function poll() {
  try {
    const response = await fetch(endpoint, { cache: 'no-store', signal: AbortSignal.timeout(3_000) })
    if ((response.status === 401 || response.status === 403) && reconnect && failures > 0) location.reload()
    if (response.ok) {
      const state = await response.json()
      display(state)
      const prompt = state.question?.id ?? (['review', 'cutover-review'].includes(state.phase) ? state.id : undefined)
      if (prompt && reviewedId !== prompt) {
        reviewedId = prompt
        if (!dialog.open) dialog.showModal()
      }
      failures = 0
    }
  } catch {
    failures += 1
  }
  setTimeout(poll, reconnect ? 600 : 2_000)
}
void poll()
