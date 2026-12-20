'use strict'
// Learnings tab. Shows findings; every change to a file goes through
// Preview → Apply (click) and can be undone. Nothing here runs on its own.
;(() => {
  const $ = (id) => document.getElementById(id)
  const { el } = CU
  const CAT = {
    waste: 'Token waste',
    model: 'Model choice',
    limits: 'Plan limits',
    hotspot: 'Projects & work'
  }
  const KIND = { rule: 'Suggested rule for Claude', habit: 'Habit for you', info: 'What this means' }
  let view = null
  let filter = 'all'
  let openPreview = null // `${id}|${which}`
  let previewData = null
  let busy = {} // id -> 'explain' | 'apply'
  let flash = {} // id -> message
  const openEvidence = new Set()

  // ---------- tabs ----------
  function showTab(t) {
    const learn = t === 'learnings'
    $('tab-learnings').hidden = !learn
    $('tab-usage').hidden = learn
    $('tab-btn-usage').setAttribute('aria-selected', String(!learn))
    $('tab-btn-learnings').setAttribute('aria-selected', String(learn))
    $('refresh').hidden = learn
    if (learn) markSeen()
    window.scrollTo(0, 0)
  }
  $('tab-btn-usage').addEventListener('click', () => showTab('usage'))
  $('tab-btn-learnings').addEventListener('click', () => showTab('learnings'))
  window.cuDetails.onTab(showTab)

  function markSeen() {
    if (!view || !view.result) return
    const ids = view.result.findings.filter((f) => !f.seen).map((f) => f.id)
    if (ids.length) window.learn.seen(ids)
  }

  // ---------- render ----------
  function render() {
    const v = view
    const r = v && v.result
    const badge = $('learn-badge')
    const fresh = r ? r.findings.filter((f) => f.status === 'new' && !f.seen).length : 0
    badge.hidden = !fresh
    badge.textContent = String(fresh)

    const stats = $('learn-stats')
    if (v && v.status === 'running') {
      const p = v.progress || {}
      stats.textContent = p.total ? `Analysing… ${p.done} of ${p.total} transcripts` : 'Analysing…'
    } else if (r) {
      const s = r.stats
      stats.textContent = `From ${s.sessions} sessions and ${s.subagents} subagents in the last ${s.windowDays} days (${CU.tokens(s.totalTokens)} tokens) · analysed ${CU.ago(new Date(r.ranAt).toISOString())}`
    } else stats.textContent = v && v.error ? `Analysis failed: ${v.error}` : 'Not analysed yet — click "Analyse again".'
    $('learn-run').disabled = !!(v && v.status === 'running')
    $('learn-run').textContent = v && v.status === 'running' ? 'Analysing…' : 'Analyse again'

    renderFilters(r)
    const list = $('learn-list')
    list.replaceChildren()
    if (!r) return
    const shown = r.findings.filter((f) =>
      filter === 'applied' ? f.status === 'applied' : filter === 'dismissed' ? f.status === 'dismissed' : f.status !== 'dismissed' && (filter === 'all' || f.category === filter)
    )
    if (!shown.length) list.append(el('p', 'empty', filter === 'all' ? 'No learnings right now — your recent sessions look efficient.' : 'Nothing here.'))
    shown.forEach((f) => list.append(card(f)))

    const pend = r.pending || []
    $('learn-pending-sec').hidden = !pend.length
    $('learn-pending').replaceChildren(...pend.map((p) => el('li', null, p)))
  }

  function renderFilters(r) {
    const box = $('learn-filters')
    box.replaceChildren()
    const f = (r && r.findings) || []
    const count = (pred) => f.filter(pred).length
    const chips = [
      ['all', 'All', count((x) => x.status !== 'dismissed')],
      ...Object.entries(CAT).map(([k, n]) => [k, n, count((x) => x.category === k && x.status !== 'dismissed')]),
      ['applied', 'Applied', count((x) => x.status === 'applied')],
      ['dismissed', 'Dismissed', count((x) => x.status === 'dismissed')]
    ]
    for (const [k, n, c] of chips) {
      if (!c && k !== 'all' && k !== filter) continue
      const b = el('button', null, `${n} · ${c}`)
      b.setAttribute('aria-pressed', String(filter === k))
      b.addEventListener('click', () => {
        filter = k
        render()
      })
      box.append(b)
    }
  }

  function card(f) {
    const c = el('article', `lc ${f.status}`)
    const tags = el('div', 'ltags')
    tags.append(el('span', `tag cat-${f.category}`, CAT[f.category] || f.category))
    if (f.recurring && f.recurring.n >= 2) tags.append(el('span', 'tag rec', `In ${f.recurring.n} of your last ${f.recurring.of} sessions`))
    if (f.status === 'new' && !f.seen) tags.append(el('span', 'tag new', 'New'))
    tags.append(el('span', 'tag conf', `${f.confidence} confidence`))
    c.append(tags, el('h3', 'ltitle', f.title), el('p', 'lsum', f.summary))
    if (f.tokens) {
      const share = f.share != null ? (f.share < 0.1 ? '<0.1%' : `${f.share.toFixed(f.share < 10 ? 1 : 0)}%`) : null
      c.append(el('p', 'impact', `≈ ${CU.tokens(f.tokens)} tokens${share ? ` · ${share} of your ${view.result.stats.windowDays}-day usage` : ''} (estimate)`))
    }
    if (f.evidence && f.evidence.length) {
      const det = el('details', 'evidence')
      det.open = openEvidence.has(f.id)
      det.addEventListener('toggle', () => (det.open ? openEvidence.add(f.id) : openEvidence.delete(f.id)))
      det.append(el('summary', null, `Evidence (${f.evidence.length})`))
      const ul = el('ul')
      f.evidence.forEach((e) => ul.append(el('li', null, e)))
      det.append(ul)
      c.append(det)
    }

    // suggestion
    const sug = el('div', `sug ${f.suggestion.kind}`)
    sug.append(el('div', 'sk', KIND[f.suggestion.kind] || 'Suggestion'), el('div', 'st', f.suggestion.text))
    c.append(sug)

    // Claude's take
    if (f.explanation) {
      const ex = el('div', 'explain')
      ex.append(el('div', 'sk', `Claude's take · ${CU.tokens(f.explanation.tokens)} tokens`), el('p', null, f.explanation.why))
      if (f.explanation.habit) ex.append(el('p', 'exh', `For you: ${f.explanation.habit}`))
      if (f.explanation.rule) ex.append(el('p', 'exr', `Rule for Claude: ${f.explanation.rule}`))
      c.append(ex)
    }

    // applied banner
    if (f.status === 'applied' && f.appliedAction) {
      const ab = el('div', 'applied')
      ab.append(el('span', null, `✓ Applied to ${f.appliedAction.file}`))
      const u = el('button', 'btn small', 'Undo')
      u.addEventListener('click', async () => {
        const r = await window.learn.undo(f.id)
        flash[f.id] = r.ok ? 'Undone — the line was removed.' : `Couldn't undo: ${r.error}`
        render()
      })
      ab.append(u)
      c.append(ab)
    }

    // preview panel
    const key = (which) => `${f.id}|${which}`
    if (openPreview && openPreview.startsWith(f.id + '|') && previewData) {
      const pv = el('div', 'preview')
      pv.append(el('div', 'sk', 'This will change one file'))
      pv.append(el('div', 'pfile', previewData.file))
      const pre = el('pre')
      pre.textContent = previewData.adds.map((l) => '+ ' + l).join('\n')
      pv.append(pre, el('p', 'pnote', previewData.note))
      const row = el('div', 'prow')
      const ok = el('button', 'btn primary', previewData.already ? 'Already there' : 'Apply this change')
      ok.disabled = previewData.already
      ok.addEventListener('click', async () => {
        const which = openPreview.split('|')[1]
        busy[f.id] = 'apply'
        render()
        const r = await window.learn.apply(f.id, which === 'ai' ? 'ai' : Number(which))
        delete busy[f.id]
        openPreview = null
        previewData = null
        flash[f.id] = r.ok ? 'Applied. Claude picks it up in new sessions.' : `Couldn't apply: ${r.error}`
        render()
      })
      const cancel = el('button', 'btn', 'Cancel')
      cancel.addEventListener('click', () => {
        openPreview = null
        previewData = null
        render()
      })
      row.append(ok, cancel)
      pv.append(row)
      c.append(pv)
    }

    // actions
    const acts = el('div', 'acts')
    const addPreviewBtn = (label, which) => {
      const b = el('button', 'btn', label)
      b.addEventListener('click', async () => {
        previewData = await window.learn.preview(f.id, which)
        openPreview = key(which)
        render()
      })
      acts.append(b)
    }
    if (f.status !== 'applied') {
      f.actions.forEach((a, i) => {
        if (a.kind === 'claude-md-line') addPreviewBtn(`${a.label}…`, i)
        else if (a.kind === 'copy') {
          const b = el('button', 'btn', a.label)
          b.addEventListener('click', async () => {
            await window.learn.copy(a.text)
            flash[f.id] = 'Copied to clipboard.'
            render()
          })
          acts.append(b)
        }
      })
      if (f.explanation && f.explanation.rule) addPreviewBtn("Use Claude's rule instead…", 'ai')
    }
    const ask = el('button', 'btn ghost', busy[f.id] === 'explain' ? 'Asking Claude…' : f.explanation ? 'Ask Claude again (~1–2k tokens)' : 'Ask Claude why (~1–2k tokens)')
    ask.disabled = busy[f.id] === 'explain'
    ask.addEventListener('click', async () => {
      busy[f.id] = 'explain'
      render()
      const r = await window.learn.explain(f.id)
      delete busy[f.id]
      if (!r.ok) flash[f.id] = `Claude couldn't answer: ${r.error}`
      render()
    })
    acts.append(ask)
    const dis = el('button', 'btn ghost', f.status === 'dismissed' ? 'Restore' : 'Dismiss')
    dis.addEventListener('click', () => window.learn.dismiss(f.id, f.status !== 'dismissed'))
    if (f.status !== 'applied') acts.append(dis)
    c.append(acts)
    if (flash[f.id]) c.append(el('p', 'flash', flash[f.id]))
    return c
  }

  $('learn-run').addEventListener('click', () => window.learn.run())
  window.learn.onUpdate((v) => {
    view = v
    render()
    if (!$('tab-learnings').hidden) markSeen()
  })
  window.learn.get().then((v) => {
    view = v
    render()
  })
  setInterval(() => view && render(), 60000)
})()
