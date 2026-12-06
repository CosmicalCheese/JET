import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Download, Loader2, Pause, Play, Square, Music } from 'lucide-react'
import { FileDropzone } from '../../components/ui/FileDropzone'
import { Button } from '../../components/ui/Button'
import { Slider } from '../../components/ui/Slider'
import { Select } from '../../components/ui/Select'
import { ProgressBar } from '../../components/ui/ProgressBar'
import { downloadBlob, formatFileSize } from '../../lib/utils'
import {
  DEFAULT_SETTINGS,
  buildMidi,
  decodeToModelRate,
  noteName,
  quantize,
  runModel,
  type ModelOutput,
  type Note,
  type NoteSettings,
} from './transcribe'

type Stage = 'idle' | 'decoding' | 'analyzing' | 'done' | 'error'
type Listen = 'midi' | 'original' | 'both'

const INSTRUMENTS = [
  { value: '0', label: 'Acoustic Piano' },
  { value: '4', label: 'Electric Piano' },
  { value: '24', label: 'Nylon Guitar' },
  { value: '25', label: 'Steel Guitar' },
  { value: '33', label: 'Electric Bass' },
  { value: '40', label: 'Violin' },
  { value: '48', label: 'Strings' },
  { value: '52', label: 'Choir Aahs' },
  { value: '56', label: 'Trumpet' },
  { value: '65', label: 'Alto Sax' },
  { value: '73', label: 'Flute' },
  { value: '80', label: 'Square Lead' },
  { value: '81', label: 'Saw Lead' },
]

const QUANTIZE = [
  { value: '0', label: 'Off' },
  { value: '1', label: '1/4' },
  { value: '2', label: '1/8' },
  { value: '4', label: '1/16' },
  { value: '8', label: '1/32' },
]

const ROW_H = 6
const KEY_W = 36

export function AudioToMidiPage() {
  const [file, setFile] = useState<File | null>(null)
  const [stage, setStage] = useState<Stage>('idle')
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState('')
  const [original, setOriginal] = useState<AudioBuffer | null>(null)
  const [output, setOutput] = useState<ModelOutput | null>(null)
  const [rawNotes, setRawNotes] = useState<Note[]>([])
  const [processing, setProcessing] = useState(false)

  const [settings, setSettings] = useState<NoteSettings>(DEFAULT_SETTINGS)
  const [bpm, setBpm] = useState(120)
  const [division, setDivision] = useState(0)
  const [program, setProgram] = useState(0)
  const [zoom, setZoom] = useState(80) // px per second
  const [listen, setListen] = useState<Listen>('midi')

  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const workerRef = useRef<Worker | null>(null)
  const reqIdRef = useRef(0)
  const runIdRef = useRef(0)
  const playRef = useRef<{
    ctx: AudioContext
    t0: number // ctx time at which song time 0 happens
    nextIdx: number
    timer: number
    raf: number
    nodes: AudioScheduledSourceNode[]
  } | null>(null)

  const notes = useMemo(
    () => (division > 0 ? quantize(rawNotes, bpm, division) : rawNotes),
    [rawNotes, bpm, division],
  )
  const duration = original?.duration ?? 0

  // ---- Worker for note extraction (keeps the UI responsive on long files) ----
  useEffect(() => {
    const w = new Worker(new URL('./notes.worker.ts', import.meta.url), { type: 'module' })
    w.onmessage = (e: MessageEvent<{ id: number; notes?: Note[]; error?: string }>) => {
      if (e.data.id !== reqIdRef.current) return
      setProcessing(false)
      if (e.data.notes) setRawNotes(e.data.notes)
      else setError(e.data.error ?? 'Note extraction failed')
    }
    workerRef.current = w
    return () => w.terminate()
  }, [])

  // Send model output once, then only settings on change (debounced).
  const sentOutputRef = useRef<ModelOutput | null>(null)
  useEffect(() => {
    if (!output || !workerRef.current) return
    const handle = setTimeout(() => {
      const id = ++reqIdRef.current
      setProcessing(true)
      const msg: { id: number; settings: NoteSettings; output?: ModelOutput } = { id, settings }
      if (sentOutputRef.current !== output) {
        msg.output = output
        sentOutputRef.current = output
      }
      workerRef.current!.postMessage(msg)
    }, 250)
    return () => clearTimeout(handle)
  }, [output, settings])

  // ---- Transcription ----
  const handleFiles = async (files: File[]) => {
    const f = files[0]
    if (!f) return
    stop()
    const runId = ++runIdRef.current
    setFile(f)
    setError('')
    setOutput(null)
    setRawNotes([])
    setOriginal(null)
    setTime(0)
    setProgress(0)
    setStage('decoding')
    try {
      const { mono, original } = await decodeToModelRate(f)
      if (runId !== runIdRef.current) return
      setOriginal(original)
      setStage('analyzing')
      const out = await runModel(mono, (p) => {
        if (runId === runIdRef.current) setProgress(Math.round(p * 100))
      })
      if (runId !== runIdRef.current) return
      setOutput(out)
      setStage('done')
    } catch (err) {
      if (runId !== runIdRef.current) return
      console.error(err)
      setError(err instanceof Error ? err.message : String(err))
      setStage('error')
    }
  }

  // ---- Playback ----
  const stop = useCallback(() => {
    const p = playRef.current
    if (!p) return
    clearInterval(p.timer)
    cancelAnimationFrame(p.raf)
    p.nodes.forEach((n) => {
      try { n.stop() } catch { /* already stopped */ }
    })
    void p.ctx.close()
    playRef.current = null
    setPlaying(false)
  }, [])

  useEffect(() => stop, [stop])

  const play = useCallback(
    (from: number) => {
      stop()
      const ctx = new AudioContext()
      void ctx.resume()
      const master = ctx.createGain()
      master.gain.value = 0.25
      master.connect(ctx.destination)
      const t0 = ctx.currentTime + 0.05 - from
      const nodes: AudioScheduledSourceNode[] = []

      if ((listen === 'original' || listen === 'both') && original) {
        const src = ctx.createBufferSource()
        src.buffer = original
        const g = ctx.createGain()
        g.gain.value = listen === 'both' ? 0.6 : 1
        src.connect(g).connect(ctx.destination)
        src.start(t0 + from, from)
        nodes.push(src)
      }

      const state = { ctx, t0, nextIdx: notes.findIndex((n) => n.start + n.duration > from), timer: 0, raf: 0, nodes }
      if (state.nextIdx < 0) state.nextIdx = notes.length

      const schedule = () => {
        if (listen === 'original') return
        const horizon = ctx.currentTime - t0 + 0.4
        while (state.nextIdx < notes.length && notes[state.nextIdx].start < horizon) {
          const n = notes[state.nextIdx++]
          const start = Math.max(ctx.currentTime, t0 + n.start)
          const end = t0 + n.start + n.duration
          if (end <= start) continue
          const osc = ctx.createOscillator()
          osc.type = 'triangle'
          osc.frequency.value = 440 * Math.pow(2, (n.pitch - 69) / 12)
          const env = ctx.createGain()
          const peak = 0.15 + n.velocity * 0.6
          env.gain.setValueAtTime(0, start)
          env.gain.linearRampToValueAtTime(peak, start + 0.008)
          env.gain.setTargetAtTime(peak * 0.6, start + 0.01, 0.15)
          env.gain.setTargetAtTime(0, end, 0.04)
          osc.connect(env).connect(master)
          osc.start(start)
          osc.stop(end + 0.3)
          nodes.push(osc)
          osc.onended = () => {
            const i = nodes.indexOf(osc)
            if (i >= 0) nodes.splice(i, 1)
          }
        }
      }
      schedule()
      state.timer = window.setInterval(schedule, 100)

      const tick = () => {
        const t = ctx.currentTime - t0
        if (t >= duration) {
          stop()
          setTime(0)
          return
        }
        setTime(Math.max(0, t))
        state.raf = requestAnimationFrame(tick)
      }
      state.raf = requestAnimationFrame(tick)
      playRef.current = state
      setPlaying(true)
    },
    [listen, notes, original, duration, stop],
  )

  // Restart playback when what you hear changes mid-play.
  useEffect(() => {
    if (playRef.current) play(time)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listen, notes])

  // ---- Piano roll ----
  const pitchRange = useMemo(() => {
    if (!notes.length) return { lo: 48, hi: 84 }
    let lo = 127, hi = 0
    for (const n of notes) {
      if (n.pitch < lo) lo = n.pitch
      if (n.pitch > hi) hi = n.pitch
    }
    return { lo: Math.max(0, lo - 2), hi: Math.min(127, hi + 2) }
  }, [notes])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !duration) return
    const { lo, hi } = pitchRange
    const rows = hi - lo + 1
    const w = Math.ceil(KEY_W + duration * zoom)
    const h = rows * ROW_H
    const dpr = window.devicePixelRatio || 1
    canvas.width = w * dpr
    canvas.height = h * dpr
    canvas.style.width = `${w}px`
    canvas.style.height = `${h}px`
    const ctx = canvas.getContext('2d')!
    ctx.scale(dpr, dpr)

    const y = (p: number) => (hi - p) * ROW_H

    // Rows
    for (let p = lo; p <= hi; p++) {
      const black = [1, 3, 6, 8, 10].includes(p % 12)
      ctx.fillStyle = black ? '#1c1c20' : '#232328'
      ctx.fillRect(KEY_W, y(p), w - KEY_W, ROW_H)
      if (p % 12 === 0) {
        ctx.fillStyle = '#3f3f46'
        ctx.fillRect(KEY_W, y(p) + ROW_H - 1, w - KEY_W, 1)
      }
    }

    // Beat grid
    const beat = 60 / bpm
    for (let b = 0, i = 0; b < duration; b += beat, i++) {
      ctx.fillStyle = i % 4 === 0 ? '#3f3f46' : '#2a2a30'
      ctx.fillRect(KEY_W + b * zoom, 0, 1, h)
    }

    // Notes
    for (const n of notes) {
      const a = 0.45 + n.velocity * 0.55
      ctx.fillStyle = `rgba(59,130,246,${a})`
      ctx.fillRect(KEY_W + n.start * zoom, y(n.pitch) + 0.5, Math.max(2, n.duration * zoom - 1), ROW_H - 1)
    }

    // Keyboard
    for (let p = lo; p <= hi; p++) {
      const black = [1, 3, 6, 8, 10].includes(p % 12)
      ctx.fillStyle = black ? '#27272a' : '#e4e4e7'
      ctx.fillRect(0, y(p), KEY_W - 1, ROW_H - (black ? 0 : 0.5))
      if (p % 12 === 0) {
        ctx.fillStyle = '#52525b'
        ctx.font = '9px monospace'
        ctx.fillText(noteName(p), 2, y(p) + ROW_H)
      }
    }
  }, [notes, pitchRange, duration, zoom, bpm])

  // Keep the playhead in view while playing.
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !playing) return
    const x = KEY_W + time * zoom
    if (x < el.scrollLeft || x > el.scrollLeft + el.clientWidth - 40) el.scrollLeft = x - 60
  }, [time, zoom, playing])

  const seekFromEvent = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const x = e.clientX - rect.left - KEY_W
    if (x < 0) return
    const t = Math.min(duration, x / zoom)
    setTime(t)
    if (playRef.current) play(t)
  }

  const exportMidi = () => {
    const base = file?.name.replace(/\.[^.]+$/, '') || 'transcription'
    const bytes = buildMidi(notes, { bpm, program, name: base })
    downloadBlob(new Blob([bytes as BlobPart], { type: 'audio/midi' }), `${base}.mid`)
  }

  const set = <K extends keyof NoteSettings>(k: K, v: NoteSettings[K]) => setSettings((s) => ({ ...s, [k]: v }))
  const busy = stage === 'decoding' || stage === 'analyzing'

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-zinc-900">Audio to MIDI</h2>
        <p className="text-sm text-zinc-500 mt-2">
          Transcribe audio into MIDI notes with Spotify's Basic Pitch model. Works best on a single instrument or voice.
          Full mixed songs come out noisy.
        </p>
      </div>

      <FileDropzone
        onFiles={handleFiles}
        accept="audio/*"
        label="Drop an audio file here"
        description="MP3, WAV, OGG, FLAC, M4A — processed locally in your browser"
      />

      {file && (
        <div className="flex items-center gap-3 text-xs text-zinc-500">
          <Music size={14} />
          <span>{file.name} ({formatFileSize(file.size)})</span>
          {duration > 0 && <span>· {formatTime(duration)}</span>}
        </div>
      )}

      {busy && (
        <div className="bg-white border border-zinc-200 rounded-lg p-4 space-y-2">
          <div className="flex items-center gap-2 text-sm text-zinc-700">
            <Loader2 size={14} className="animate-spin" />
            {stage === 'decoding' ? 'Decoding audio…' : `Analyzing pitches… ${progress}%`}
          </div>
          <ProgressBar value={stage === 'decoding' ? 0 : progress} />
          <p className="text-xs text-zinc-400">The first run downloads the model and TensorFlow.js (~1 MB model).</p>
        </div>
      )}

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg p-3">
          Couldn't process this file: {error}
        </div>
      )}

      {stage === 'done' && (
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_260px] gap-6">
          <div className="space-y-4 min-w-0">
            <div className="flex items-center gap-3 flex-wrap">
              <Button size="sm" onClick={() => (playing ? stop() : play(time))} disabled={!notes.length && listen === 'midi'}>
                {playing ? <><Pause size={14} /> Pause</> : <><Play size={14} /> Play</>}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => { stop(); setTime(0) }}>
                <Square size={12} /> Stop
              </Button>
              <div className="flex gap-1 bg-zinc-100 rounded-lg p-1">
                {(['midi', 'original', 'both'] as Listen[]).map((l) => (
                  <button
                    key={l}
                    onClick={() => setListen(l)}
                    className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${listen === l ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-700'}`}
                  >
                    {l === 'midi' ? 'MIDI' : l === 'original' ? 'Original' : 'Both'}
                  </button>
                ))}
              </div>
              <div className="flex-1" />
              <span className="text-xs text-zinc-500 font-mono">
                {formatTime(time)} / {formatTime(duration)}
              </span>
            </div>

            <div className="bg-white border border-zinc-200 rounded-lg p-3">
              <div ref={scrollRef} className="overflow-auto max-h-[480px] rounded bg-zinc-900 relative">
                <div className="relative w-fit cursor-crosshair" onClick={seekFromEvent}>
                  <canvas ref={canvasRef} className="block" />
                  <div
                    className="absolute top-0 bottom-0 w-0.5 bg-red-500 pointer-events-none"
                    style={{ left: KEY_W + time * zoom }}
                  />
                </div>
              </div>
              <div className="flex items-center justify-between mt-2 text-xs text-zinc-500">
                <span>
                  {processing ? 'Updating notes…' : `${notes.length} notes`}
                  {notes.length > 0 && ` · ${noteName(pitchRange.lo + 2)}–${noteName(pitchRange.hi - 2)}`}
                </span>
                <span>Click the roll to seek</span>
              </div>
            </div>
          </div>

          <div className="space-y-4">
            <div className="bg-white border border-zinc-200 rounded-lg p-4 space-y-3">
              <p className="text-xs font-bold text-zinc-700 uppercase tracking-wide">Detection</p>
              <Slider
                label="Note sensitivity"
                displayValue={`${Math.round((1 - settings.onsetThreshold) * 100)}%`}
                min={0.05} max={0.95} step={0.05}
                value={1 - settings.onsetThreshold}
                onChange={(e) => set('onsetThreshold', +(1 - +e.target.value).toFixed(2))}
              />
              <Slider
                label="Sustain sensitivity"
                displayValue={`${Math.round((1 - settings.frameThreshold) * 100)}%`}
                min={0.05} max={0.95} step={0.05}
                value={1 - settings.frameThreshold}
                onChange={(e) => set('frameThreshold', +(1 - +e.target.value).toFixed(2))}
              />
              <Slider
                label="Min note length"
                displayValue={`${settings.minNoteMs} ms`}
                min={20} max={500} step={10}
                value={settings.minNoteMs}
                onChange={(e) => set('minNoteMs', +e.target.value)}
              />
              <Slider
                label="Lowest note"
                displayValue={noteName(settings.minPitch)}
                min={21} max={108}
                value={settings.minPitch}
                onChange={(e) => set('minPitch', Math.min(+e.target.value, settings.maxPitch))}
              />
              <Slider
                label="Highest note"
                displayValue={noteName(settings.maxPitch)}
                min={21} max={108}
                value={settings.maxPitch}
                onChange={(e) => set('maxPitch', Math.max(+e.target.value, settings.minPitch))}
              />
              <label className="flex items-center gap-2 text-xs text-zinc-600">
                <input
                  type="checkbox"
                  checked={settings.melodiaTrick}
                  onChange={(e) => set('melodiaTrick', e.target.checked)}
                  className="accent-blue-600"
                />
                Recover faint notes (slower)
              </label>
              <button
                onClick={() => setSettings(DEFAULT_SETTINGS)}
                className="text-xs text-blue-600 hover:underline"
              >
                Reset to defaults
              </button>
            </div>

            <div className="bg-white border border-zinc-200 rounded-lg p-4 space-y-3">
              <p className="text-xs font-bold text-zinc-700 uppercase tracking-wide">MIDI</p>
              <label className="block space-y-1">
                <span className="block text-xs font-medium text-zinc-600">Tempo (BPM)</span>
                <input
                  type="number"
                  min={20} max={300}
                  value={bpm}
                  onChange={(e) => setBpm(Math.min(300, Math.max(20, +e.target.value || 120)))}
                  className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700 outline-none focus:border-blue-400 focus:ring-1 focus:ring-blue-400"
                />
              </label>
              <Select
                label="Quantize"
                options={QUANTIZE}
                value={String(division)}
                onChange={(e) => setDivision(+e.target.value)}
              />
              <Select
                label="Instrument"
                options={INSTRUMENTS}
                value={String(program)}
                onChange={(e) => setProgram(+e.target.value)}
              />
              <p className="text-xs text-zinc-400">
                Set the song's real tempo before quantizing so notes line up with bars in MuseScore or your DAW.
              </p>
              <Slider
                label="Zoom"
                displayValue={`${zoom} px/s`}
                min={20} max={300} step={10}
                value={zoom}
                onChange={(e) => setZoom(+e.target.value)}
              />
            </div>

            <Button onClick={exportMidi} disabled={!notes.length || processing} className="w-full">
              <Download size={14} /> Download .mid
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

function formatTime(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return '0:00'
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}
