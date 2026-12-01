import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { api, errorMessage } from '../api'
import type { ExtractedMaterial } from '../types'
import type { Notify } from '../ui/useToast'
import { inferTopic } from './materialDraft'

const TOPICS = ['复习', '出行', '活动', '其他']
const FILE_TYPES = ['.pdf', '.docx', '.pptx', '.md', '.markdown', '.txt', '.csv']
const MAX_BYTES = 20 * 1024 * 1024

type RowState = 'waiting' | 'reading' | 'ready' | 'read_failed' | 'save_failed' | 'saved'

interface Row {
  index: number
  file: File
  state: RowState
  title: string
  topic: string
  inferredTopic: string
  chars: number
  body: string
  sourceFile: string
  kind: 'courseware' | 'manual'
  error: string
}

function baseName(name: string) {
  return name.replace(/\.[^.]+$/, '')
}

function badReason(file: File): string {
  if (file.size > MAX_BYTES) return '超过 20 MB'
  const lower = file.name.toLowerCase()
  return FILE_TYPES.some((ext) => lower.endsWith(ext)) ? '' : '格式不支持'
}

function canSave(row: Row) {
  return row.state === 'ready' || row.state === 'save_failed'
}

/** 串行读取文件，全部读取结束后统一保存。 */
export function BatchImport({ files, onClose, onSaved, toast }: {
  files: File[]
  onClose: () => void
  onSaved: () => void
  toast: Notify
}) {
  const [rows, setRows] = useState<Row[]>(() =>
    files.map((file, index) => ({
      index,
      file,
      state: 'waiting' as RowState,
      title: baseName(file.name),
      topic: '其他',
      inferredTopic: '其他',
      chars: 0,
      body: '',
      sourceFile: '',
      kind: 'manual' as const,
      error: '',
    })),
  )
  const [sharedTopic, setSharedTopic] = useState('')
  const [saving, setSaving] = useState(false)
  const [progress, setProgress] = useState('')
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  function update(index: number, patch: Partial<Row>) {
    setRows((prev) => prev.map((row) => (row.index === index ? { ...row, ...patch } : row)))
  }

  const applyExtracted = useEffectEvent((index: number, file: File, data: ExtractedMaterial) => {
    const body = data.excerpt || ''
    const paged = /\.(?:pdf|pptx|docx)$/i.test(file.name)
    const inferredTopic = inferTopic([data.suggested_title, file.name, body.slice(0, 12000)].join(' '), paged)
    update(index, {
      state: 'ready',
      body,
      chars: data.chars || body.length,
      title: (data.suggested_title || baseName(file.name)).slice(0, 120),
      topic: sharedTopic || inferredTopic,
      inferredTopic,
      sourceFile: file.name.slice(0, 200),
      kind: paged ? 'courseware' : 'manual',
    })
  })

  // 串行读取，限制同时解析的文件数。
  useEffect(() => {
    let cancelled = false
    async function run() {
      for (let i = 0; i < files.length; i++) {
        if (cancelled) return
        const file = files[i]
        const bad = badReason(file)
        if (bad) {
          update(i, { state: 'read_failed', error: bad })
          continue
        }
        update(i, { state: 'reading' })
        try {
          const form = new FormData()
          form.append('file', file)
          const data = await api<ExtractedMaterial>('POST', '/materials/extract', form)
          if (cancelled) return
          applyExtracted(i, file, data)
        } catch (err) {
          if (!cancelled) update(i, { state: 'read_failed', error: errorMessage(err) })
        }
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [files])

  function applyTopic(value: string) {
    setSharedTopic(value)
    setRows((prev) => prev.map((row) => canSave(row) ? { ...row, topic: value || row.inferredTopic } : row))
  }

  const ready = rows.filter(canSave)
  const reading = rows.some((row) => row.state === 'waiting' || row.state === 'reading')
  const readFailures = rows.filter((row) => row.state === 'read_failed').length

  async function saveAll() {
    if (saving || reading || !ready.length) return
    setSaving(true)
    let saved = 0
    for (const [index, row] of ready.entries()) {
      if (!alive.current) break
      setProgress('正在保存 ' + (index + 1) + '/' + ready.length + '：' + row.title)
      try {
        await api('POST', '/materials', {
          title: (row.title.trim() || baseName(row.file.name)).slice(0, 120),
          topic: (row.topic.trim() || '其他').slice(0, 40),
          excerpt: row.body,
          source_kind: row.kind,
          source_url: null,
          source_file: row.sourceFile || null,
          note: null,
          status: row.body ? 'citable' : 'unusable',
        })
        saved += 1
        if (alive.current) update(row.index, { state: 'saved', error: '' })
      } catch (err) {
        if (alive.current) update(row.index, { state: 'save_failed', error: errorMessage(err) })
      }
    }
    if (saved) onSaved()
    if (!alive.current) return
    setSaving(false)
    setProgress('')
    const saveFailures = ready.length - saved
    if (saveFailures || readFailures) {
      const summary = ['已保存 ' + saved + ' 份材料']
      if (saveFailures) summary.push(saveFailures + ' 份保存失败，可重试')
      if (readFailures) summary.push(readFailures + ' 份读取失败')
      toast(summary.join('，'), true)
      return
    }
    toast('已保存 ' + saved + ' 份材料')
    onClose()
  }

  return (
    <>
    <div
      className="batch-backdrop"
      aria-hidden="true"
      onClick={() => { if (!saving) onClose() }}
    />
    <div className="batch-drawer" role="dialog" aria-modal="true" aria-label="批量导入材料">
      <div className="drawer-head">
        <h2 style={{ fontSize: 17, fontWeight: 700 }}>批量导入 {files.length} 个文件</h2>
        <button className="btn quiet sm" type="button" aria-label="关闭批量导入" disabled={saving} onClick={onClose}>
          ✕
        </button>
      </div>
      <p className="batch-tip">
        逐个读取正文，读完点「全部保存」。主题已按内容自动推断，也可以在这里统一成同一个。
      </p>
      <div className="batch-topic">
        <label htmlFor="batchSharedTopic">这批统一主题</label>
        <select
          id="batchSharedTopic"
          className="select"
          value={sharedTopic}
          disabled={saving}
          onChange={(event) => applyTopic(event.currentTarget.value)}
        >
          <option value="">不统一，各自推断</option>
          {TOPICS.map((topic) => (
            <option key={topic} value={topic}>{topic}</option>
          ))}
        </select>
      </div>
      <div className="batch-rows">
        {rows.map((row) => {
          const editable = canSave(row)
          const failed = row.state === 'read_failed' || row.state === 'save_failed'
          return (
            <div className={'batch-row' + (failed ? ' bad' : '')} key={row.index}>
              <div className="batch-file" title={row.file.name}>{row.file.name}</div>
              <div className="batch-meta">
                {row.state === 'waiting' && <span className="badge">等待读取</span>}
                {row.state === 'reading' && <span className="badge">正在读取…</span>}
                {row.state === 'ready' && <span className="badge ok">{row.chars} 字</span>}
                {row.state === 'saved' && <span className="badge ok">✓ 已保存</span>}
                {failed && <span className="badge bad">✕ {row.error}</span>}
              </div>
              {editable || row.state === 'saved' ? (
                <div className="batch-fields">
                  <input
                    className="input"
                    value={row.title}
                    maxLength={120}
                    disabled={!editable || saving}
                    aria-label="标题"
                    onChange={(event) => update(row.index, { title: event.currentTarget.value })}
                  />
                  <select
                    className="select"
                    value={row.topic}
                    disabled={!editable || saving}
                    aria-label="主题"
                    onChange={(event) => update(row.index, { topic: event.currentTarget.value })}
                  >
                    {(TOPICS.includes(row.topic) ? TOPICS : [...TOPICS, row.topic]).map((topic) => (
                      <option key={topic} value={topic}>{topic}</option>
                    ))}
                  </select>
                </div>
              ) : null}
            </div>
          )
        })}
      </div>
      <div className="batch-foot">
        <span className="batch-progress">{saving ? progress : reading ? '读取结束后可保存' : '可保存 ' + ready.length + ' 份'}</span>
        <button className="btn quiet" type="button" disabled={saving} onClick={onClose}>关闭</button>
        <button className="btn" type="button" disabled={saving || reading || !ready.length} onClick={() => void saveAll()}>
          {saving ? '保存中…' : '全部保存（' + ready.length + '）'}
        </button>
      </div>
    </div>
    </>
  )
}
