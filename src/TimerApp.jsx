import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer
} from 'recharts'
import { supabase } from './supabaseClient'
import LogView from './LogView'
import AdminPage from './AdminPage'
import { validateDisplayName } from './validateDisplayName'

const POMODORO_WORK = 25 * 60
const POMODORO_BREAK = 5 * 60
const STORAGE_KEY = 'research-timer-sessions'
const LEGENDARY_KEY = 'research-timer-legendary'
const POINTS_KEY = 'research-timer-points'
const ACTIVE_KEY = 'research-timer-active'

function loadLegendaryHistory() {
  try {
    return JSON.parse(localStorage.getItem(LEGENDARY_KEY) || '[]')
  } catch { return [] }
}

function loadPointsData() {
  try { return JSON.parse(localStorage.getItem(POINTS_KEY) || '[]') }
  catch { return [] }
}

// 50分ボーナス絵文字のロール
function roll50Emoji() {
  const r = Math.random() * 100
  if (r < 20) return '🎁'
  if (r < 50) return '⚡️'
  return '🐤'
}

function get50Bonus(emoji) {
  if (emoji === '🎁') return 3   // スーパーレア
  if (emoji === '⚡️') return 2  // レア
  return 1                        // ノーマル: 🐤
}

function get100Bonus(emoji) {
  if (['🌟', '🌍'].includes(emoji)) return 5   // スーパーレア
  if (['🦖', '🚀'].includes(emoji)) return 4   // レア
  return 3                                       // ノーマル: 🌊, 🧸
}

const FAVORITE_WORDS = [
  '人は自ら掴んだ本質しか、腹に落ちんのだ',
  'その努力の先に神が宿るから',
  '「審判の誤審」に惑わされてしまった',
  '少しの違いに歴戦の違いが宿る',
  '不正解は無意味を意味しない。',
]

// ─── Web Audio API (Start ボタン押下時に unlock → setInterval からも再生可) ───
let _audioCtx = null

function getAudioCtx() {
  if (!_audioCtx || _audioCtx.state === 'closed') {
    _audioCtx = new (window.AudioContext || window.webkitAudioContext)()
  }
  return _audioCtx
}

// ユーザー操作時に呼び出して AudioContext を解放する
function ensureAudioUnlocked() {
  const ctx = getAudioCtx()
  if (ctx.state === 'suspended') ctx.resume()
}

const _bufferCache = {}

async function loadBuffer(url) {
  if (_bufferCache[url]) return _bufferCache[url]
  const ctx = getAudioCtx()
  const res = await fetch(url)
  const arr = await res.arrayBuffer()
  const buf = await ctx.decodeAudioData(arr)
  _bufferCache[url] = buf
  return buf
}

function playBuffer(buffer, volume = 1.0) {
  return new Promise(resolve => {
    const ctx = getAudioCtx()
    const src = ctx.createBufferSource()
    src.buffer = buffer
    const gain = ctx.createGain()
    gain.gain.value = volume
    src.connect(gain)
    gain.connect(ctx.destination)
    src.onended = resolve
    src.start()
  })
}

// ポモドーロ終了: 1回再生
async function playWorkChime() {
  try {
    const buf = await loadBuffer('/pomodoro-end.mp3')
    await playBuffer(buf)
  } catch {}
}

// 休憩終了: 1回再生
async function playBreakChime() {
  try {
    const buf = await loadBuffer('/break-end.mp3')
    await playBuffer(buf)
  } catch {}
}

function sendNotification(title, body) {
  if (Notification?.permission !== 'granted') return
  try { new Notification(title, { body }) } catch {}
}

// ─── 休憩ピアノ ───
// HTMLAudioElement で再生する（Web Audio と違い、タブが隠れても・他の画面に
// 切り替えても AudioContext の suspend で止まらない。ice/fire と同じ方式）
// 要素はシングルトンなので、重複再生も構造的に起こらない
let _pianoAudio = null
let _pianoShouldPlay = false
let _pianoUnlocked = false

function getPianoAudio() {
  if (_pianoAudio) return _pianoAudio
  const audio = new Audio('/piano.mp3')
  audio.preload = 'auto'
  audio.volume = 0.5
  // 鳴ってよいのは _pianoShouldPlay が true のときだけ。アンロック用の play() や
  // ブラウザ都合の再生再開が漏れても、ここで必ず止める（音は出ない）
  audio.addEventListener('play', () => {
    _pianoUnlocked = true
    if (_pianoShouldPlay) return
    audio.pause()
    try { audio.currentTime = 0 } catch {}
  })
  // iOS はフォアグラウンド復帰時などに勝手に pause することがあるので自動再開
  audio.addEventListener('pause', () => {
    if (!_pianoShouldPlay || audio.ended) return
    setTimeout(() => {
      if (_pianoShouldPlay && audio.paused && !audio.ended) {
        audio.play().catch(() => {})
      }
    }, 300)
  })
  audio.addEventListener('ended', () => { _pianoShouldPlay = false })
  _pianoAudio = audio
  return audio
}

// ユーザー操作中に一度 play/pause して iOS の自動再生制限を解除する
// （休憩開始はユーザー操作から離れたタイミングなので、これがないと弾かれる）
// muted のまま再生しても iOS は「常に許可」扱いにするだけで非 muted 再生の
// 許可は下りない。必ず muted を外した状態で play() を呼ぶこと。
// 実際に音が出ないことは同期 pause() ではなく上の 'play' ハンドラが保証する
// （Safari では同期 pause() が負けて再生が始まってしまうことがある）
function unlockPianoAudio() {
  if (_pianoUnlocked || _pianoShouldPlay) return
  const audio = getPianoAudio()
  audio.muted = false
  audio.play()?.catch(() => {})
  audio.pause()
  try { audio.currentTime = 0 } catch {}
}

function playBreakPiano({ restart = false } = {}) {
  const audio = getPianoAudio()
  // 最後まで鳴り終わっている休憩の続き → 頭から鳴らし直さない
  if (!restart && audio.ended) return
  _pianoShouldPlay = true
  audio.muted = false
  if (restart) { try { audio.currentTime = 0 } catch {} }
  audio.play().catch(() => {})
}

// 一時停止: 再生位置は保つ
function pauseBreakPiano() {
  _pianoShouldPlay = false
  _pianoAudio?.pause()
}

// 停止: 頭出しまで戻す
function stopBreakPiano() {
  pauseBreakPiano()
  if (_pianoAudio) { try { _pianoAudio.currentTime = 0 } catch {} }
}

// スタンバイ復帰時・ユーザー操作時など、鳴り続けるべきなのに止まっていたら再開する
function resumeBreakPianoIfNeeded() {
  if (_pianoShouldPlay && _pianoAudio?.paused && !_pianoAudio.ended) {
    _pianoAudio.play().catch(() => {})
  }
}

function loadLocalSessions() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]')
  } catch {
    return []
  }
}

function formatTime(seconds) {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = seconds % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function formatDate(dateStr) {
  const d = new Date(dateStr)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function toDateStr(date) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function buildChartData(sessions) {
  const map = {}
  sessions.forEach(s => {
    const d = s.date
    map[d] = (map[d] || 0) + s.duration
  })
  const sorted = Object.keys(map).sort()
  const last7 = sorted.slice(-7)
  return last7.map(d => ({ date: formatDate(d), minutes: Math.round(map[d] / 60) }))
}

function CustomTooltip({ active, payload, label }) {
  if (active && payload && payload.length) {
    return (
      <div style={{ background: '#fff', border: '1px solid #ddd', borderRadius: 6, padding: '8px 12px' }}>
        <p style={{ fontSize: 13, color: '#555' }}>{label}</p>
        <p style={{ fontSize: 15, fontWeight: 600, color: '#4f7cff' }}>{payload[0].value} 分</p>
      </div>
    )
  }
  return null
}

function RandomWord() {
  const [word, setWord] = useState(() =>
    FAVORITE_WORDS[Math.floor(Math.random() * FAVORITE_WORDS.length)]
  )

  const shuffle = () => {
    const next = FAVORITE_WORDS[Math.floor(Math.random() * FAVORITE_WORDS.length)]
    setWord(next)
  }

  return (
    <div
      onClick={shuffle}
      style={{
        marginTop: 8,
        padding: '20px 24px',
        textAlign: 'center',
        color: '#333',
        fontSize: 14,
        fontStyle: 'italic',
        cursor: 'pointer',
        userSelect: 'none',
        letterSpacing: '0.03em',
        lineHeight: 1.7,
      }}
      title="クリックで切り替え"
    >
      {word}
    </div>
  )
}

export default function TimerApp({ user, profile, isAdmin = false, onProfileChange }) {
  const [sessions, setSessions] = useState([])
  const [sessionsLoading, setSessionsLoading] = useState(true)
  const [localData, setLocalData] = useState(loadLocalSessions)
  const [migrating, setMigrating] = useState(false)
  const [legendaryHistory, setLegendaryHistory] = useState(loadLegendaryHistory)
  const [pointsData, setPointsData] = useState(loadPointsData)
  const [fiftyEmoji, setFiftyEmoji] = useState(() => {
    const todayStr = toDateStr(new Date())
    return loadPointsData().find(r => r.date === todayStr)
      ?.milestones?.find(m => m.level === 50)?.bonusEmoji || null
  })

  const [mode, setMode] = useState('free')
  const [phase, setPhase] = useState('work')
  const [status, setStatus] = useState('idle')
  const [elapsed, setElapsed] = useState(0)
  const [pomodoroLeft, setPomodoroLeft] = useState(POMODORO_WORK)
  const [sessionStart, setSessionStart] = useState(null)
  const [accumulatedWork, setAccumulatedWork] = useState(0)
  const [bgMusic, setBgMusic] = useState('off')
  const [view, setView] = useState('timer')
  const [alarmMessage, setAlarmMessage] = useState(null)
  const [restored, setRestored] = useState(false)
  const [workMin, setWorkMin] = useState(25)
  const [breakMin, setBreakMin] = useState(5)

  const intervalRef = useRef(null)
  const runStartRef = useRef(null)    // Date.now() when current run segment began
  const baseElapsedRef = useRef(0)    // free: seconds accumulated before current run
  const baseLeftRef = useRef(POMODORO_WORK) // pomodoro: seconds left at start of current run
  const sessionStartRef = useRef(null)
  const userIdRef = useRef(user.id)
  const communityIdRef = useRef(profile?.community_id ?? null)
  const musicRef = useRef(null)
  const musicKeyRef = useRef('off')
  const pendingAlarmRef = useRef(null) // 'work' | 'break' | null — pending alarm to retry on visibility
  const achievedRef = useRef(null)    // { [dateStr]: Set<'25'|'50'|'100'> } — prevents double-awarding
  const statusRef = useRef('idle')
  const shouldPlayMusicRef = useRef(false)
  const pianoActiveRef = useRef(false)
  const pomodoroWorkRef = useRef(POMODORO_WORK)
  const pomodoroBreakRef = useRef(POMODORO_BREAK)


  // profileがnullのまま表示された場合にバックグラウンドで1回だけ再取得
  useEffect(() => {
    if (profile !== null) return
    const timer = setTimeout(async () => {
      const { data } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', user.id)
        .maybeSingle()
      if (data) onProfileChange(data)
    }, 2000)
    return () => clearTimeout(timer)
  }, [profile, user.id, onProfileChange])

  // communityIdRefをprofileの変化に追従させる
  useEffect(() => {
    communityIdRef.current = profile?.community_id ?? null
  }, [profile])

  // Load sessions from Supabase
  const fetchSessions = useCallback(async () => {
    const { data } = await supabase
      .from('sessions')
      .select('*')
      .eq('user_id', user.id)
      .order('started_at', { ascending: false })
    if (data) setSessions(data)
    setSessionsLoading(false)
  }, [user.id])

  const fetchSessionsRef = useRef(fetchSessions)
  useEffect(() => { fetchSessionsRef.current = fetchSessions }, [fetchSessions])

  useEffect(() => { fetchSessions() }, [fetchSessions])
  useEffect(() => { sessionStartRef.current = sessionStart }, [sessionStart])
  useEffect(() => { statusRef.current = status }, [status])
  useEffect(() => { pomodoroWorkRef.current = workMin * 60 }, [workMin])
  useEffect(() => { pomodoroBreakRef.current = breakMin * 60 }, [breakMin])

  // Restore timer state from localStorage on mount (survives page refresh / accidental close)
  useEffect(() => {
    const saved = (() => {
      try { return JSON.parse(localStorage.getItem(ACTIVE_KEY)) } catch { return null }
    })()
    if (!saved) return
    // Discard saves older than 8 hours
    if (saved.savedAt && Date.now() - saved.savedAt > 8 * 3600 * 1000) {
      localStorage.removeItem(ACTIVE_KEY)
      return
    }
    const timePassed = saved.status === 'running' && saved.savedAt
      ? Math.floor((Date.now() - saved.savedAt) / 1000)
      : 0
    setMode(saved.mode || 'free')
    if (saved.sessionStart) setSessionStart(new Date(saved.sessionStart))
    if (saved.mode === 'free' || !saved.mode) {
      const restoredElapsed = (saved.elapsed || 0) + timePassed
      baseElapsedRef.current = restoredElapsed
      setElapsed(restoredElapsed)
    } else {
      const restoredLeft = Math.max(0, (saved.pomodoroLeft ?? pomodoroWorkRef.current) - timePassed)
      baseLeftRef.current = restoredLeft
      setPomodoroLeft(restoredLeft)
      setPhase(saved.phase || 'work')
      setAccumulatedWork(saved.accumulatedWork || 0)
    }

    if (saved.status === 'running') {
      // Was actively running when page was killed — auto-resume seamlessly
      runStartRef.current = Date.now()
      intervalRef.current = setInterval(() => tickRef.current(), 1000)
      setStatus('running')
    } else {
      setStatus('paused')
      setRestored(true)
    }
  }, []) // mount only

  // Persist active timer state to localStorage every tick (survives refresh / crash)
  useEffect(() => {
    if (status === 'idle') {
      localStorage.removeItem(ACTIVE_KEY)
      return
    }
    localStorage.setItem(ACTIVE_KEY, JSON.stringify({
      mode,
      status,
      sessionStart: sessionStart?.toISOString() ?? null,
      elapsed,
      pomodoroLeft,
      phase,
      accumulatedWork,
      savedAt: Date.now(),
    }))
  }, [status, mode, sessionStart, elapsed, pomodoroLeft, phase, accumulatedWork])

  // 計測中だけ、伊東ゼミ Virtual Lab に「いま研究しています」と知らせる（本人が設定で入にしたときだけ有効）。
  // 送るのは連携トークンと running だけで、研究時間そのものは送らない。時間はラボが Supabase から取り込む。
  // 連携していない、またはラボ側で自動着席が切なら、ラボは何もしないで返す。
  const labToldRef = useRef(false)
  useEffect(() => {
    const token = localStorage.getItem(LAB_TOKEN_KEY)
    if (!LAB_URL || !token) return
    const tell = (running) => {
      fetch(LAB_URL + '/api/timer/presence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, running }),
        keepalive: !running,
      }).catch(() => {})
    }
    if (status === 'running') {
      labToldRef.current = true
      tell(true)
      // ラボ側の在室は7分で切れるので、その半分の間隔で知らせ続ける。
      const id = setInterval(() => tell(true), 3 * 60000)
      const leave = () => { if (labToldRef.current) { labToldRef.current = false; tell(false) } }
      window.addEventListener('pagehide', leave)
      return () => { clearInterval(id); window.removeEventListener('pagehide', leave) }
    }
    if (labToldRef.current) { labToldRef.current = false; tell(false) }
  }, [status])

  // Warn before unloading while timer is active
  useEffect(() => {
    const handler = (e) => {
      if (status === 'running' || status === 'paused') {
        e.preventDefault()
        e.returnValue = ''
      }
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [status])

  // Migrate localStorage data to Supabase
  const migrateLocalData = async () => {
    if (localData.length === 0) return
    setMigrating(true)
    const inserts = localData.map(s => ({
      user_id: user.id,
      date: s.date,
      started_at: s.startedAt || new Date().toISOString(),
      duration: s.duration,
      mode: s.mode || 'free',
      community_id: communityIdRef.current,
    }))
    const { error } = await supabase.from('sessions').insert(inserts)
    if (!error) {
      localStorage.removeItem(STORAGE_KEY)
      setLocalData([])
      await fetchSessions()
    }
    setMigrating(false)
  }

  const today = toDateStr(new Date())
  const todayTotal = sessions
    .filter(s => s.date === today)
    .reduce((sum, s) => sum + s.duration, 0)
  const chartData = buildChartData(sessions)

  const milestone = todayTotal >= 100 * 60
    ? { label: 'Legendary!', bg: '#fff0f0' }
    : todayTotal >= 50 * 60
    ? { label: 'Great work!', bg: '#f0f4ff' }
    : todayTotal >= 25 * 60
    ? { label: 'Good!', bg: '#f0fff4' }
    : null

  const isLegendary = todayTotal >= 100 * 60
  const legendaryEmoji = useMemo(() => {
    if (!isLegendary) return ''
    const todayStr = toDateStr(new Date())
    const existing = legendaryHistory.find(e => e.date === todayStr)
    if (existing) return existing.emoji
    const EMOJIS = [
      { e: '🌟', w: 10 },
      { e: '🌍', w: 10 },
      { e: '🦖', w: 15 },
      { e: '🚀', w: 15 },
      { e: '🌊', w: 20 },
      { e: '🧸', w: 30 },
    ]
    let r = Math.random() * 100
    for (const { e, w } of EMOJIS) {
      r -= w
      if (r <= 0) return e
    }
    return '🧸'
  }, [isLegendary, legendaryHistory])

  // Record legendary emoji once per day when milestone is first reached
  useEffect(() => {
    if (!isLegendary || !legendaryEmoji) return
    const todayStr = toDateStr(new Date())
    setLegendaryHistory(prev => {
      if (prev.some(e => e.date === todayStr)) return prev
      const updated = [...prev, { date: todayStr, emoji: legendaryEmoji }]
      localStorage.setItem(LEGENDARY_KEY, JSON.stringify(updated))
      return updated
    })
  }, [isLegendary, legendaryEmoji])

  // Award points when daily milestones are crossed (25 / 50 / 100 min)
  useEffect(() => {
    const todayStr = toDateStr(new Date())
    // Lazy-init achievedRef from localStorage so page refreshes don't double-award
    if (achievedRef.current === null) {
      achievedRef.current = {}
      loadPointsData().forEach(({ date, milestones }) => {
        achievedRef.current[date] = new Set(milestones.map(m => String(m.level)))
      })
    }
    if (!achievedRef.current[todayStr]) achievedRef.current[todayStr] = new Set()
    const done = achievedRef.current[todayStr]
    const newMilestones = []

    if (todayTotal >= 25 * 60 && !done.has('25')) {
      done.add('25')
      newMilestones.push({ level: 25, base: 3, bonusEmoji: null, bonusPoints: 0 })
    }
    if (todayTotal >= 50 * 60 && !done.has('50')) {
      done.add('50')
      const emoji = roll50Emoji()
      setFiftyEmoji(emoji)
      newMilestones.push({ level: 50, base: 2, bonusEmoji: emoji, bonusPoints: get50Bonus(emoji) })
    }
    if (todayTotal >= 100 * 60 && !done.has('100') && legendaryEmoji) {
      done.add('100')
      newMilestones.push({ level: 100, base: 3, bonusEmoji: legendaryEmoji, bonusPoints: get100Bonus(legendaryEmoji) })
    }

    if (newMilestones.length === 0) return

    setPointsData(prev => {
      const idx = prev.findIndex(r => r.date === todayStr)
      const updated = [...prev]
      if (idx >= 0) {
        updated[idx] = { ...updated[idx], milestones: [...updated[idx].milestones, ...newMilestones] }
      } else {
        updated.push({ date: todayStr, milestones: newMilestones })
      }
      localStorage.setItem(POINTS_KEY, JSON.stringify(updated))
      return updated
    })

    // Supabase にも保存してランキングへ反映（失敗しても動作に影響しない）
    supabase.from('daily_points').upsert(
      newMilestones.map(m => ({
        user_id: userIdRef.current,
        date: todayStr,
        level: m.level,
        base_points: m.base,
        bonus_emoji: m.bonusEmoji,
        bonus_points: m.bonusPoints,
        community_id: communityIdRef.current,
      })),
      { onConflict: 'user_id,date,level' }
    ).then(({ error }) => { if (error) console.warn('daily_points save failed:', error) })
  }, [todayTotal, legendaryEmoji])

  const totalPoints = useMemo(
    () => pointsData.reduce((sum, { milestones }) =>
      sum + milestones.reduce((s, m) => s + m.base + m.bonusPoints, 0), 0),
    [pointsData]
  )

  const clearInterval_ = useCallback(() => {
    if (intervalRef.current) {
      clearInterval(intervalRef.current)
      intervalRef.current = null
    }
  }, [])

  const tick = useCallback(() => {
    if (!runStartRef.current) return
    const secondsIntoRun = Math.floor((Date.now() - runStartRef.current) / 1000)

    if (mode === 'free') {
      setElapsed(baseElapsedRef.current + secondsIntoRun)
    } else {
      const newLeft = baseLeftRef.current - secondsIntoRun
      if (newLeft <= 0) {
        clearInterval_()
        if (phase === 'work') {
          pendingAlarmRef.current = 'work'
          setAlarmMessage('⏰ 作業終了！ 休憩に入りましょう')
          document.title = '⏰ ポモドーロ終了！'
          playWorkChime()
          sendNotification('⏰ 作業終了！', '休憩に入りましょう')
        } else {
          pendingAlarmRef.current = 'break'
          setAlarmMessage('⏰ 休憩終了！ 次のポモドーロを始めましょう')
          document.title = '⏰ 休憩終了！'
          playBreakChime()
          sendNotification('⏰ 休憩終了！', '次のポモドーロを始めましょう')
        }
        if (phase === 'work') {
          // Stop background music immediately when break starts
          shouldPlayMusicRef.current = false
          musicRef.current?.pause()
          // Save completed Pomodoro session immediately
          const start = sessionStartRef.current || new Date()
          supabase.from('sessions').insert({
            user_id: userIdRef.current,
            date: toDateStr(start),
            started_at: start.toISOString(),
            duration: pomodoroWorkRef.current,
            mode: 'pomodoro',
          }).then(({ error }) => {
            if (!error) fetchSessionsRef.current()
          })
          setPhase('break')
          setPomodoroLeft(pomodoroBreakRef.current)
          // Auto-start break timer
          baseLeftRef.current = pomodoroBreakRef.current
          runStartRef.current = Date.now()
          setStatus('running')
          intervalRef.current = setInterval(() => tickRef.current(), 1000)
        } else {
          runStartRef.current = null
          setPhase('work')
          setPomodoroLeft(pomodoroWorkRef.current)
          setStatus('idle')
        }
      } else {
        setPomodoroLeft(newLeft)
      }
    }
  }, [mode, phase, clearInterval_])

  const tickRef = useRef(tick)
  useEffect(() => { tickRef.current = tick }, [tick])

  const start = useCallback(() => {
    if (status === 'running') return
    // 通知許可リクエスト（初回のみダイアログ表示）
    if (Notification?.permission === 'default') Notification.requestPermission()
    // ユーザー操作でAudioContextを解放し、アラーム音をプリロード
    ensureAudioUnlocked()
    loadBuffer('/pomodoro-end.mp3').catch(() => {})
    loadBuffer('/break-end.mp3').catch(() => {})
    unlockPianoAudio()
    pendingAlarmRef.current = null
    setAlarmMessage(null)
    document.title = '研究タイマーα版'
    runStartRef.current = Date.now()
    if (status === 'idle') {
      setSessionStart(new Date())
      if (mode === 'free') {
        setElapsed(0)
        baseElapsedRef.current = 0
      } else {
        baseLeftRef.current = pomodoroLeft
      }
    } else {
      // resuming from pause: pick up from current displayed values
      baseElapsedRef.current = elapsed
      baseLeftRef.current = pomodoroLeft
    }
    setStatus('running')
    intervalRef.current = setInterval(() => tickRef.current(), 1000)
  }, [status, mode, elapsed, pomodoroLeft])

  const pause = useCallback(() => {
    if (status !== 'running') return
    clearInterval_()
    // Sync state to exact current time before freezing
    if (runStartRef.current) {
      const s = Math.floor((Date.now() - runStartRef.current) / 1000)
      if (mode === 'free') {
        setElapsed(baseElapsedRef.current + s)
      } else {
        setPomodoroLeft(prev => Math.max(0, baseLeftRef.current - s))
      }
      runStartRef.current = null
    }
    setStatus('paused')
  }, [status, clearInterval_, mode])

  const stop = useCallback(async () => {
    clearInterval_()
    // Get accurate time (may be mid-interval when stop is pressed)
    const finalElapsed = runStartRef.current
      ? baseElapsedRef.current + Math.floor((Date.now() - runStartRef.current) / 1000)
      : elapsed
    const finalLeft = runStartRef.current
      ? Math.max(0, baseLeftRef.current - Math.floor((Date.now() - runStartRef.current) / 1000))
      : pomodoroLeft
    runStartRef.current = null
    const workSeconds = mode === 'free'
      ? finalElapsed
      : accumulatedWork + (phase === 'work' ? pomodoroWorkRef.current - finalLeft : 0)

    if (workSeconds > 0) {
      const sessionDate = toDateStr(sessionStart || new Date())
      const sessionStartedAt = (sessionStart || new Date()).toISOString()
      const { error } = await supabase
        .from('sessions')
        .insert({
          user_id: userIdRef.current,
          date: sessionDate,
          started_at: sessionStartedAt,
          duration: workSeconds,
          mode,
        })
      if (error) {
        // Cloud save failed — fall back to localStorage so data is never lost
        // The migration banner will appear automatically for syncing later
        const fallback = { date: sessionDate, startedAt: sessionStartedAt, duration: workSeconds, mode }
        const updated = [fallback, ...loadLocalSessions()]
        localStorage.setItem(STORAGE_KEY, JSON.stringify(updated))
        setLocalData(updated)
      } else {
        fetchSessionsRef.current()
      }
    }

    setRestored(false)
    pendingAlarmRef.current = null
    setAlarmMessage(null)
    document.title = '研究タイマーα版'
    setStatus('idle')
    setElapsed(0)
    setPomodoroLeft(pomodoroWorkRef.current)
    setPhase('work')
    setAccumulatedWork(0)
    setSessionStart(null)
  }, [clearInterval_, elapsed, mode, accumulatedWork, phase, pomodoroLeft, sessionStart, user.id])

  const switchMode = useCallback((newMode) => {
    if (status !== 'idle') return
    setMode(newMode)
    setElapsed(0)
    setPomodoroLeft(pomodoroWorkRef.current)
    setPhase('work')
    setAccumulatedWork(0)
  }, [status])

  const handleDeleteSession = useCallback(async (sessionId) => {
    const { error } = await supabase.from('sessions').delete().eq('id', sessionId)
    if (!error) setSessions(prev => prev.filter(s => s.id !== sessionId))
    return !error
  }, [])

  const handleAddManualSession = useCallback(async (date, minutes) => {
    const { error } = await supabase.from('sessions').insert({
      user_id: userIdRef.current,
      date,
      started_at: new Date().toISOString(),
      duration: minutes * 60,
      mode: 'manual',
    })
    if (!error) fetchSessionsRef.current()
    return !error
  }, [])

  const handleLogout = async () => {
    await supabase.auth.signOut()
  }

  useEffect(() => () => clearInterval_(), [clearInterval_])

  // Background music — plays while timer is running (work and break phases)
  useEffect(() => {
    const shouldPlay = status === 'running' && bgMusic !== 'off'
    shouldPlayMusicRef.current = shouldPlay
    if (!shouldPlay) {
      musicRef.current?.pause()
      return
    }
    const MUSIC_SRC = { ice: '/ice3.m4a', fire: '/fire.mp3' }
    if (!musicRef.current || musicKeyRef.current !== bgMusic) {
      musicRef.current?.pause()
      const audio = new Audio(MUSIC_SRC[bgMusic])
      audio.loop = true
      audio.volume = 0.4
      musicRef.current = audio
      musicKeyRef.current = bgMusic
    }
    // Guard: skip if already playing to avoid iOS restarting from beginning
    if (musicRef.current.paused) {
      musicRef.current.play().catch(() => {})
    }
  }, [status, bgMusic])

  useEffect(() => () => { musicRef.current?.pause() }, [])

  // Piano — 休憩中は再生を維持（画面遷移・バックグラウンドでも止めない）
  useEffect(() => {
    if (!(mode === 'pomodoro' && phase === 'break')) {
      // 休憩が終わった／作業に戻った → 停止して頭出し
      pianoActiveRef.current = false
      stopBreakPiano()
      return
    }
    if (status !== 'running') {
      // タイマー一時停止中は再生位置を保ったまま止める
      pauseBreakPiano()
      return
    }
    if (pianoActiveRef.current) {
      // 同じ休憩の途中（再開・再レンダー）→ 頭出しせず続きから
      playBreakPiano()
    } else {
      pianoActiveRef.current = true
      playBreakPiano({ restart: true })
    }
  }, [status, phase, mode])

  useEffect(() => () => stopBreakPiano(), [])

  // 休憩開始時の自動再生がブラウザに弾かれた場合、次のユーザー操作で鳴らし直す
  useEffect(() => {
    const retry = () => resumeBreakPianoIfNeeded()
    document.addEventListener('pointerdown', retry)
    document.addEventListener('keydown', retry)
    return () => {
      document.removeEventListener('pointerdown', retry)
      document.removeEventListener('keydown', retry)
    }
  }, [])

  useEffect(() => {
    document.body.style.background = milestone?.bg || '#f5f5f5'
    return () => { document.body.style.background = '' }
  }, [milestone?.bg])

  // Recalculate immediately when screen wakes from standby; retry alarm if pending
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        // AudioContextを再開（停止中のピアノノードも再開される）
        ensureAudioUnlocked()
        // Replay alarm if it fired while page was hidden/audio was suspended
        if (pendingAlarmRef.current === 'work') playWorkChime()
        else if (pendingAlarmRef.current === 'break') playBreakChime()
        tickRef.current()
        // Restart interval if iOS suspended and killed it while timer was running
        if (statusRef.current === 'running' && !intervalRef.current) {
          intervalRef.current = setInterval(() => tickRef.current(), 1000)
        }
        // Resume music if iOS suspended it during standby
        if (shouldPlayMusicRef.current && musicRef.current?.paused) {
          musicRef.current.play().catch(() => {})
        }
        // Resume break piano if it was suspended while the screen was off
        resumeBreakPianoIfNeeded()
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => document.removeEventListener('visibilitychange', handleVisibility)
  }, [])

  const isPomodoro = mode === 'pomodoro'
  const displayTime = isPomodoro ? pomodoroLeft : elapsed
  const pomodoroTotal = phase === 'work' ? pomodoroWorkRef.current : pomodoroBreakRef.current
  const progress = isPomodoro ? (pomodoroTotal - pomodoroLeft) / pomodoroTotal : 0

  const phaseColor = phase === 'work' ? '#4f7cff' : '#34c97e'
  const phaseLabel = phase === 'work' ? '作業中' : '休憩中'
  const radius = 70
  const circumference = 2 * Math.PI * radius
  const strokeDash = circumference * progress

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <h1 style={{ fontSize: 22, fontWeight: 700, color: '#222' }}>研究タイマーα版</h1>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ fontSize: 13, color: '#aaa' }}>{profile?.display_name || user.email}</span>
          <button
            onClick={handleLogout}
            style={{
              padding: '6px 14px',
              border: '1.5px solid #e0e0e0',
              borderRadius: 6,
              background: '#fff',
              color: '#777',
              fontSize: 13,
              cursor: 'pointer',
            }}
          >
            ログアウト
          </button>
        </div>
      </div>

      {/* Migration Banner */}
      {view === 'timer' && localData.length > 0 && (
        <div style={{
          background: '#fffbe6',
          border: '1px solid #ffe58f',
          borderRadius: 10,
          padding: '14px 18px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}>
          <p style={{ fontSize: 13, color: '#7d6300', margin: 0 }}>
            このデバイスに {localData.length} 件のローカル記録があります。クラウドに移行しますか？
          </p>
          <button
            onClick={migrateLocalData}
            disabled={migrating}
            style={{
              padding: '6px 16px',
              background: migrating ? '#aaa' : '#4f7cff',
              color: '#fff',
              border: 'none',
              borderRadius: 6,
              fontWeight: 600,
              fontSize: 13,
              cursor: migrating ? 'not-allowed' : 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            {migrating ? '移行中...' : 'クラウドに移行'}
          </button>
        </div>
      )}

      {/* Navigation */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        {['free', 'pomodoro'].map(m => (
          <button
            key={m}
            onClick={() => { setView('timer'); switchMode(m) }}
            style={{
              padding: '8px 14px',
              borderRadius: 20,
              border: 'none',
              cursor: status !== 'idle' && view === 'timer' ? 'not-allowed' : 'pointer',
              background: view === 'timer' && mode === m ? '#4f7cff' : '#e0e0e0',
              color: view === 'timer' && mode === m ? '#fff' : '#555',
              fontWeight: 600,
              fontSize: 14,
              transition: 'background 0.2s',
            }}
          >
            {m === 'free' ? '自由計測' : 'ポモドーロ'}
          </button>
        ))}
        <button
          onClick={() => setView('log')}
          style={{
            padding: '8px 14px',
            borderRadius: 6,
            border: 'none',
            cursor: 'pointer',
            background: view === 'log' ? '#4f7cff' : '#e0e0e0',
            color: view === 'log' ? '#fff' : '#555',
            fontWeight: 600,
            fontSize: 14,
            transition: 'background 0.2s',
          }}
        >
          ログ
        </button>
        <button
          onClick={() => setView('settings')}
          style={{
            padding: '8px 14px',
            borderRadius: 6,
            border: 'none',
            cursor: 'pointer',
            background: view === 'settings' ? '#4f7cff' : '#e0e0e0',
            color: view === 'settings' ? '#fff' : '#555',
            fontWeight: 600,
            fontSize: 14,
            transition: 'background 0.2s',
          }}
        >
          設定
        </button>
        {isAdmin && (
          <button
            onClick={() => setView('admin')}
            style={{
              padding: '8px 14px',
              borderRadius: 6,
              border: 'none',
              cursor: 'pointer',
              background: view === 'admin' ? '#ee5a24' : '#e0e0e0',
              color: view === 'admin' ? '#fff' : '#555',
              fontWeight: 600,
              fontSize: 14,
              transition: 'background 0.2s',
            }}
          >
            管理
          </button>
        )}
      </div>

      {view === 'log' && <LogView sessions={sessions} legendaryHistory={legendaryHistory} totalPoints={totalPoints} displayName={profile?.display_name} communityId={profile?.community_id ?? null} />}
      {view === 'settings' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <SettingsCard user={user} profile={profile} onProfileSaved={onProfileChange} />
          <PostCard user={user} profile={profile} />
          <LabLinkCard />
          <EditCard
            sessions={sessions}
            onDelete={handleDeleteSession}
            onAdd={handleAddManualSession}
          />
        </div>
      )}
      {view === 'admin' && isAdmin && <AdminPage />}

      {view === 'timer' && <>

      {/* Restore Banner */}
      {restored && (
        <div style={{
          background: '#f0f4ff',
          border: '1.5px solid #4f7cff',
          borderRadius: 10,
          padding: '12px 18px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}>
          <span style={{ fontSize: 13, color: '#3a5fc8' }}>
            前回のセッションを復元しました。再開または終了してください。
          </span>
          <button
            onClick={() => setRestored(false)}
            style={{
              padding: '4px 12px',
              background: 'transparent',
              border: '1px solid #4f7cff',
              borderRadius: 6,
              color: '#4f7cff',
              fontSize: 12,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            閉じる
          </button>
        </div>
      )}

      {/* Milestone label */}
      {milestone && (
        <div style={{
          textAlign: 'center',
          fontSize: 22,
          fontWeight: 700,
          color: '#444',
          letterSpacing: '0.04em',
        }}>
          {milestone.label}
          {isLegendary && legendaryEmoji && ` ${legendaryEmoji}`}
          {!isLegendary && todayTotal >= 50 * 60 && fiftyEmoji && ` ${fiftyEmoji}`}
        </div>
      )}

      {/* Alarm Banner */}
      {alarmMessage && (
        <div style={{
          background: '#fff3cd',
          border: '2px solid #ffc107',
          borderRadius: 12,
          padding: '16px 20px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          animation: 'pulse 1s infinite',
        }}>
          <span style={{ fontSize: 16, fontWeight: 700, color: '#856404' }}>{alarmMessage}</span>
          <button
            onClick={() => {
              pendingAlarmRef.current = null
              setAlarmMessage(null)
              document.title = '研究タイマーα版'
            }}
            style={{
              padding: '6px 16px',
              background: '#ffc107',
              border: 'none',
              borderRadius: 6,
              fontWeight: 700,
              fontSize: 13,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            OK
          </button>
        </div>
      )}

      {/* Timer Card */}
      <div style={{
        background: '#fff',
        borderRadius: 16,
        padding: 32,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 24,
        boxShadow: '0 2px 12px rgba(0,0,0,0.07)',
      }}>
        {isPomodoro && status !== 'idle' && (
          <span style={{
            fontSize: 13,
            fontWeight: 600,
            color: phaseColor,
            background: phase === 'work' ? '#eef2ff' : '#e6faf3',
            padding: '4px 14px',
            borderRadius: 20,
          }}>
            {phaseLabel}
          </span>
        )}

        {isPomodoro ? (
          <svg width={180} height={180} viewBox="0 0 180 180">
            <circle cx={90} cy={90} r={radius} fill="none" stroke="#f0f0f0" strokeWidth={10} />
            <circle
              cx={90} cy={90} r={radius}
              fill="none"
              stroke={phaseColor}
              strokeWidth={10}
              strokeDasharray={`${strokeDash} ${circumference}`}
              strokeLinecap="round"
              transform="rotate(-90 90 90)"
              style={{ transition: 'stroke-dasharray 0.5s' }}
            />
            <text x={90} y={94} textAnchor="middle" dominantBaseline="middle"
              style={{ fontSize: 28, fontWeight: 700, fill: '#222', fontFamily: 'monospace' }}>
              {formatTime(displayTime)}
            </text>
          </svg>
        ) : (
          <div style={{ fontSize: 64, fontWeight: 700, fontFamily: 'monospace', color: '#222', letterSpacing: 2 }}>
            {formatTime(displayTime)}
          </div>
        )}

        <div style={{ display: 'flex', gap: 12 }}>
          {status === 'idle' && (
            <Btn onClick={start} color="#4f7cff">開始</Btn>
          )}
          {status === 'running' && (
            <>
              <Btn onClick={pause} color="#ff9f43">一時停止</Btn>
              <Btn onClick={stop} color="#ee5a24" outline>終了</Btn>
            </>
          )}
          {status === 'paused' && (
            <>
              <Btn onClick={start} color="#4f7cff">再開</Btn>
              <Btn onClick={stop} color="#ee5a24" outline>終了</Btn>
            </>
          )}
        </div>

        <div style={{ display: 'flex', gap: 8 }}>
            {[
              { key: 'off',  label: 'off'      },
              { key: 'ice',  label: '❄️ ice'  },
              { key: 'fire', label: '🔥 fire' },
            ].map(({ key, label }) => (
              <button
                key={key}
                onClick={() => setBgMusic(key)}
                style={{
                  padding: '6px 16px',
                  borderRadius: 20,
                  border: 'none',
                  cursor: 'pointer',
                  background: bgMusic === key ? '#4f7cff' : '#e8e8e8',
                  color: bgMusic === key ? '#fff' : '#666',
                  fontWeight: 600,
                  fontSize: 13,
                  transition: 'background 0.2s',
                }}
              >
                {label}
              </button>
            ))}
          </div>

        {isPomodoro && status === 'idle' && (
          <div style={{ display: 'flex', gap: 16, alignItems: 'center', fontSize: 13, color: '#999' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              作業
              <input
                type="number" min={1} max={90} value={workMin}
                onChange={e => {
                  const v = Math.max(1, Math.min(90, Number(e.target.value)))
                  setWorkMin(v)
                  setPomodoroLeft(v * 60)
                }}
                style={{ width: 44, textAlign: 'center', border: '1.5px solid #e0e0e0', borderRadius: 6, padding: '3px 6px', fontSize: 13 }}
              />
              分
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              休憩
              <input
                type="number" min={1} max={30} value={breakMin}
                onChange={e => setBreakMin(Math.max(1, Math.min(30, Number(e.target.value))))}
                style={{ width: 44, textAlign: 'center', border: '1.5px solid #e0e0e0', borderRadius: 6, padding: '3px 6px', fontSize: 13 }}
              />
              分
            </label>
          </div>
        )}
      </div>

      {/* Today's Total */}
      <div style={{
        background: '#fff',
        borderRadius: 16,
        padding: '20px 28px',
        boxShadow: '0 2px 12px rgba(0,0,0,0.07)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
      }}>
        <span style={{ fontSize: 15, color: '#666' }}>今日の合計研究時間</span>
        <span style={{ fontSize: 26, fontWeight: 700, fontFamily: 'monospace', color: '#4f7cff' }}>
          {formatTime(todayTotal)}
        </span>
      </div>

      {/* Chart */}
      {!sessionsLoading && chartData.length > 0 && (
        <div style={{
          background: '#fff',
          borderRadius: 16,
          padding: '24px 16px 16px',
          boxShadow: '0 2px 12px rgba(0,0,0,0.07)',
        }}>
          <h2 style={{ fontSize: 15, fontWeight: 600, color: '#444', marginBottom: 16, paddingLeft: 8 }}>
            日別研究時間（分）
          </h2>
          <ResponsiveContainer width="100%" height={200}>
            <BarChart data={chartData} margin={{ top: 4, right: 8, left: -16, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" />
              <XAxis dataKey="date" tick={{ fontSize: 12, fill: '#888' }} />
              <YAxis tick={{ fontSize: 12, fill: '#888' }} />
              <Tooltip content={<CustomTooltip />} />
              <Bar dataKey="minutes" fill="#4f7cff" radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}

      {/* Session History */}
      {!sessionsLoading && sessions.length > 0 && (
        <div style={{
          background: '#fff',
          borderRadius: 16,
          padding: '24px 24px 16px',
          boxShadow: '0 2px 12px rgba(0,0,0,0.07)',
        }}>
          <h2 style={{ fontSize: 15, fontWeight: 600, color: '#444', marginBottom: 12 }}>
            セッション履歴
          </h2>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {sessions.slice(0, 10).map(s => (
              <div key={s.id} style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '10px 0',
                borderBottom: '1px solid #f5f5f5',
                fontSize: 14,
              }}>
                <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                  <span style={{ color: '#888' }}>{formatDate(s.date)}</span>
                  <span style={{
                    fontSize: 11,
                    padding: '2px 8px',
                    borderRadius: 10,
                    background: s.mode === 'pomodoro' ? '#eef2ff' : '#f5f5f5',
                    color: s.mode === 'pomodoro' ? '#4f7cff' : '#888',
                  }}>
                    {s.mode === 'pomodoro' ? 'ポモドーロ' : s.mode === 'manual' ? '手動' : '自由'}
                  </span>
                </div>
                <span style={{ fontWeight: 600, fontFamily: 'monospace', color: '#333' }}>
                  {formatTime(s.duration)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      <RandomWord />

      </>}
    </div>
  )
}

function SettingsCard({ user, profile, onProfileSaved }) {
  const [displayName, setDisplayName] = useState(profile?.display_name || '')
  const [communityId, setCommunityId] = useState(profile?.community_id || '')
  const [joinPassword, setJoinPassword] = useState('')
  const [communities, setCommunities] = useState([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState(false)

  useEffect(() => {
    supabase.from('communities').select('id, name, requires_password').order('name').then(({ data }) => {
      if (data) setCommunities(data)
    })
  }, [])

  const selectedCommunity = communities.find(c => c.id === communityId)
  const isChangingCommunity = communityId !== (profile?.community_id || '')

  const handleSubmit = async (e) => {
    e.preventDefault()
    setError('')
    setSuccess(false)
    const nameError = validateDisplayName(displayName)
    if (nameError) { setError(nameError); return }
    if (!communityId) { setError('コミュニティを選択してください'); return }

    if (isChangingCommunity && selectedCommunity?.requires_password) {
      const { data: valid } = await supabase.rpc('verify_community_password', {
        p_community_id: communityId,
        p_password: joinPassword,
      })
      if (!valid) { setError('コミュニティのパスワードが正しくありません'); return }
    }

    setLoading(true)
    const { data, error: dbError } = await supabase
      .from('profiles')
      .upsert({ id: user.id, display_name: displayName.trim(), community_id: communityId, updated_at: new Date().toISOString() })
      .select()
      .single()
    if (dbError) {
      setError('保存に失敗しました。再度お試しください。')
    } else {
      onProfileSaved(data)
      setSuccess(true)
      setJoinPassword('')
    }
    setLoading(false)
  }

  return (
    <div style={{
      background: 'linear-gradient(135deg, #eef2ff 0%, #e8f4fd 100%)',
      borderRadius: 16,
      padding: '20px 24px',
      boxShadow: '0 2px 12px rgba(79,124,255,0.10)',
      border: '1.5px solid #c7d8fa',
    }}>
      <h2 style={{ fontSize: 15, fontWeight: 700, color: '#3a5fc8', marginBottom: 16 }}>設定変更</h2>
      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <label style={settingsLabel}>表示名</label>
          <input
            type="text"
            value={displayName}
            onChange={e => { setDisplayName(e.target.value); setSuccess(false) }}
            required
            style={settingsInput}
            placeholder="例: 研究者タロウ"
            maxLength={25}
          />
          <p style={{ fontSize: 11, color: '#aaa', margin: '4px 0 0' }}>3〜20文字・日本語英数字OK・絵文字2個まで</p>
        </div>
        <div>
          <label style={settingsLabel}>コミュニティ</label>
          <select
            value={communityId}
            onChange={e => { setCommunityId(e.target.value); setJoinPassword(''); setSuccess(false) }}
            required
            style={{ ...settingsInput, color: communityId ? '#333' : '#aaa' }}
          >
            <option value="">選択してください</option>
            {communities.map(c => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </div>
        {isChangingCommunity && selectedCommunity?.requires_password && (
          <div>
            <label style={settingsLabel}>コミュニティパスワード</label>
            <input
              type="password"
              value={joinPassword}
              onChange={e => { setJoinPassword(e.target.value); setSuccess(false) }}
              required
              style={settingsInput}
              placeholder="パスワードを入力"
            />
          </div>
        )}
        {error && (
          <p style={{ fontSize: 13, color: '#ee5a24', background: '#fff5f2', borderRadius: 6, padding: '8px 12px', margin: 0 }}>
            {error}
          </p>
        )}
        {success && (
          <p style={{ fontSize: 13, color: '#34c97e', background: '#f0fdf8', borderRadius: 6, padding: '8px 12px', margin: 0 }}>
            保存しました
          </p>
        )}
        <button
          type="submit"
          disabled={loading}
          style={{
            padding: '11px 0',
            background: loading ? '#a0b4ff' : '#4f7cff',
            color: '#fff',
            border: 'none',
            borderRadius: 8,
            fontWeight: 700,
            fontSize: 15,
            cursor: loading ? 'not-allowed' : 'pointer',
          }}
        >
          {loading ? '保存中...' : '設定を変更する'}
        </button>
      </form>
    </div>
  )
}

const settingsLabel = {
  fontSize: 13,
  fontWeight: 600,
  color: '#555',
  display: 'block',
  marginBottom: 5,
}

const settingsInput = {
  width: '100%',
  padding: '10px 12px',
  border: '1.5px solid #e0e0e0',
  borderRadius: 8,
  fontSize: 14,
  outline: 'none',
  boxSizing: 'border-box',
}

function PostCard({ user, profile }) {
  const [content, setContent] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState(false)

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!content.trim()) return
    setError('')
    setSuccess(false)
    setLoading(true)
    const { error: dbError } = await supabase
      .from('posts')
      .insert({
        user_id: user.id,
        display_name: profile?.display_name || null,
        content: content.trim(),
      })
    if (dbError) {
      setError('投稿に失敗しました。再度お試しください。')
    } else {
      setContent('')
      setSuccess(true)
    }
    setLoading(false)
  }

  return (
    <div style={{
      background: '#fff',
      borderRadius: 16,
      padding: '20px 24px',
      boxShadow: '0 2px 12px rgba(0,0,0,0.07)',
    }}>
      <h2 style={{ fontSize: 15, fontWeight: 700, color: '#444', marginBottom: 8 }}>ポスト</h2>
      <p style={{ fontSize: 13, color: '#888', marginBottom: 16 }}>アプリに対するご意見を自由にどうぞ。漫画や偉人の名言も募集します。</p>
      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <textarea
          value={content}
          onChange={e => { setContent(e.target.value); setSuccess(false) }}
          rows={4}
          maxLength={500}
          placeholder="ご意見・ご要望をお書きください"
          style={{
            width: '100%',
            padding: '10px 12px',
            border: '1.5px solid #e0e0e0',
            borderRadius: 8,
            fontSize: 14,
            outline: 'none',
            resize: 'vertical',
            boxSizing: 'border-box',
            fontFamily: 'inherit',
          }}
        />
        <span style={{ fontSize: 12, color: '#bbb', textAlign: 'right', marginTop: -8 }}>{content.length}/500</span>
        {error && (
          <p style={{ fontSize: 13, color: '#ee5a24', background: '#fff5f2', borderRadius: 6, padding: '8px 12px', margin: 0 }}>
            {error}
          </p>
        )}
        {success && (
          <p style={{ fontSize: 13, color: '#34c97e', background: '#f0fdf8', borderRadius: 6, padding: '8px 12px', margin: 0 }}>
            投稿しました。ありがとうございます！
          </p>
        )}
        <button
          type="submit"
          disabled={loading || !content.trim()}
          style={{
            padding: '11px 0',
            background: loading || !content.trim() ? '#c5d0f0' : '#4f7cff',
            color: '#fff',
            border: 'none',
            borderRadius: 8,
            fontWeight: 700,
            fontSize: 15,
            cursor: loading || !content.trim() ? 'not-allowed' : 'pointer',
          }}
        >
          {loading ? '投稿中...' : '投稿する'}
        </button>
      </form>
    </div>
  )
}

function Btn({ children, onClick, color, outline }) {
  return (
    <button
      onClick={onClick}
      style={{
        padding: '10px 28px',
        borderRadius: 8,
        border: outline ? `2px solid ${color}` : 'none',
        background: outline ? 'transparent' : color,
        color: outline ? color : '#fff',
        fontWeight: 700,
        fontSize: 15,
        cursor: 'pointer',
        transition: 'opacity 0.15s',
      }}
      onMouseEnter={e => e.currentTarget.style.opacity = '0.85'}
      onMouseLeave={e => e.currentTarget.style.opacity = '1'}
    >
      {children}
    </button>
  )
}

// 伊東ゼミ Virtual Lab との連携。ラボの画面で出したワンタイムコードをここに貼ると結びつく。
// 送るのはコードと、Supabase が発行した自分のアクセストークンだけ。パスワードは扱わない。
// 結びつくとラボから「連携トークン」が返り、以後ラボへ話しかけるときの身分証として保存する。
const LAB_URL = import.meta.env.VITE_LAB_URL || ''
const LAB_TOKEN_KEY = 'research-timer-lab-token'

function LabLinkCard() {
  const [code, setCode] = useState('')
  const [linked, setLinked] = useState(() => !!localStorage.getItem(LAB_TOKEN_KEY))
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState(null) // {kind:'ok'|'error', text}

  // すでに結びついている人も、同意の名簿に載っていなければここで載せる。
  // （名簿への登録はあとから足した仕組みなので、繋ぎ直さなくても済むようにする）
  useEffect(() => {
    if (!LAB_URL || !localStorage.getItem(LAB_TOKEN_KEY)) return
    let cancelled = false
    ;(async () => {
      const { data } = await supabase.auth.getSession()
      const uid = data?.session?.user?.id
      if (!uid || cancelled) return
      const { error: consentError } = await supabase.from('lab_links')
        .upsert({ user_id: uid }, { ignoreDuplicates: true })
      if (consentError && !cancelled) setMessage({ kind: 'error', text: '取り込みの同意を保存できませんでした: ' + consentError.message })
    })()
    return () => { cancelled = true }
  }, [linked])

  if (!LAB_URL) return null

  const submit = async (e) => {
    e.preventDefault()
    if (busy) return
    setBusy(true); setMessage(null)
    try {
      const { data } = await supabase.auth.getSession()
      const accessToken = data?.session?.access_token
      if (!accessToken) throw new Error('ログインを確認できませんでした。入り直してからお試しください。')
      const res = await fetch(LAB_URL + '/api/timer/link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, accessToken }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error || 'つなげませんでした。コードを確認してください。')
      localStorage.setItem(LAB_TOKEN_KEY, body.token)
      // 取り込みに同意した名簿に自分を載せる。ここに載っている人の分しかラボには渡らない。
      // 失敗しても結びつけ自体は成立しているので、画面は進める（次に押したときに入る）。
      const uid = data?.session?.user?.id
      if (uid) {
        const { error: consentError } = await supabase.from('lab_links')
          .upsert({ user_id: uid }, { ignoreDuplicates: true })
        if (consentError) throw new Error('つながりましたが、取り込みの同意を保存できませんでした: ' + consentError.message)
      }
      setLinked(true); setCode(''); setMessage({ kind: 'ok', text: '伊東ゼミ Virtual Lab とつながりました。' })
    } catch (err) {
      setMessage({ kind: 'error', text: err.message || 'つなげませんでした。' })
    } finally { setBusy(false) }
  }

  const unlink = async () => {
    localStorage.removeItem(LAB_TOKEN_KEY)
    // 同意の取り消し。これを消すと、ラボからは以後いっさい読めなくなる。
    const { data } = await supabase.auth.getSession()
    const uid = data?.session?.user?.id
    if (uid) {
      const { error: consentError } = await supabase.from('lab_links').delete().eq('user_id', uid)
      if (consentError) { setMessage({ kind: 'error', text: '同意の取り消しに失敗しました: ' + consentError.message }); return }
    }
    setLinked(false)
    setMessage({ kind: 'ok', text: 'この端末の連携情報を消しました。ラボ側の解除はラボの画面から行ってください。' })
  }

  return (
    <div style={{ background: '#fff', borderRadius: 16, padding: '20px 24px', boxShadow: '0 2px 12px rgba(0,0,0,0.07)' }}>
      <h2 style={{ fontSize: 15, fontWeight: 700, color: '#444', marginBottom: 4 }}>伊東ゼミ Virtual Lab との連携</h2>
      <p style={{ fontSize: 12, color: '#aaa', marginBottom: 16 }}>
        ここで記録した研究時間を、オンライン研究室の記録とつなげます。パスワードのやりとりはありません。
      </p>
      {linked ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 13, color: '#34c97e', background: '#f0fdf8', borderRadius: 6, padding: '8px 12px' }}>連携済み</span>
          <button type="button" onClick={unlink} style={{ fontSize: 13, color: '#888', background: 'none', border: 'none', cursor: 'pointer', textDecoration: 'underline' }}>
            この端末の連携情報を消す
          </button>
        </div>
      ) : (
        <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div>
            <label style={editLabel}>ラボの画面で出したコード</label>
            <input
              type="text" value={code} onChange={e => { setCode(e.target.value); setMessage(null) }}
              placeholder="ABCD-EFGH" autoComplete="off" required
              style={{ ...editInput, letterSpacing: '0.12em', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}
            />
          </div>
          <button type="submit" disabled={busy || !code.trim()} style={{
            padding: '11px 0', border: 'none', borderRadius: 8, background: busy || !code.trim() ? '#ccc' : '#4f7cff',
            color: '#fff', fontSize: 14, fontWeight: 700, cursor: busy || !code.trim() ? 'not-allowed' : 'pointer',
          }}>
            {busy ? 'つないでいます...' : 'つなぐ'}
          </button>
        </form>
      )}
      {message && (
        <p style={{
          fontSize: 13, margin: '12px 0 0', borderRadius: 6, padding: '8px 12px',
          color: message.kind === 'ok' ? '#34c97e' : '#ee5a24',
          background: message.kind === 'ok' ? '#f0fdf8' : '#fff5f2',
        }}>{message.text}</p>
      )}
    </div>
  )
}

function EditCard({ sessions, onDelete, onAdd }) {
  const [confirmId, setConfirmId] = useState(null)
  const [deleting, setDeleting] = useState(false)
  const [manualDate, setManualDate] = useState(() => toDateStr(new Date()))
  const [manualMin, setManualMin] = useState(10)
  const [adding, setAdding] = useState(false)
  const [addResult, setAddResult] = useState(null) // 'ok' | 'error' | null

  const sorted = [...sessions].sort((a, b) =>
    b.date !== a.date ? b.date.localeCompare(a.date)
      : new Date(b.started_at) - new Date(a.started_at)
  )

  const handleDeleteConfirm = async () => {
    setDeleting(true)
    const ok = await onDelete(confirmId)
    if (ok) setConfirmId(null)
    setDeleting(false)
  }

  const handleAdd = async (e) => {
    e.preventDefault()
    setAdding(true)
    setAddResult(null)
    const ok = await onAdd(manualDate, manualMin)
    setAddResult(ok ? 'ok' : 'error')
    setAdding(false)
    if (ok) setManualMin(10)
  }

  const modeLabel = (m) =>
    m === 'pomodoro' ? 'ポモドーロ' : m === 'manual' ? '手動' : '自由'

  const modeBg = (m) =>
    m === 'pomodoro' ? '#eef2ff' : m === 'manual' ? '#f0fff4' : '#f5f5f5'

  const modeColor = (m) =>
    m === 'pomodoro' ? '#4f7cff' : m === 'manual' ? '#34c97e' : '#888'

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>

      {/* Delete section */}
      <div style={{
        background: '#fff',
        borderRadius: 16,
        padding: '20px 24px',
        boxShadow: '0 2px 12px rgba(0,0,0,0.07)',
      }}>
        <h2 style={{ fontSize: 15, fontWeight: 700, color: '#444', marginBottom: 4 }}>セッションを削除</h2>
        <p style={{ fontSize: 12, color: '#aaa', marginBottom: 14 }}>長時間の誤記録などを削除できます</p>
        {sorted.length === 0 ? (
          <p style={{ fontSize: 13, color: '#bbb', margin: 0 }}>記録がありません</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {sorted.map(s => (
              <div key={s.id} style={{
                borderBottom: '1px solid #f5f5f5',
                padding: '10px 0',
              }}>
                {confirmId === s.id ? (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span style={{ fontSize: 13, color: '#ee5a24', fontWeight: 600 }}>
                      {formatDate(s.date)}　{formatTime(s.duration)}　を削除しますか？
                    </span>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                      <button
                        onClick={handleDeleteConfirm}
                        disabled={deleting}
                        style={{ padding: '5px 14px', background: '#ee5a24', color: '#fff', border: 'none', borderRadius: 6, fontSize: 12, fontWeight: 700, cursor: 'pointer' }}
                      >
                        {deleting ? '...' : '削除'}
                      </button>
                      <button
                        onClick={() => setConfirmId(null)}
                        style={{ padding: '5px 12px', background: '#f0f0f0', color: '#666', border: 'none', borderRadius: 6, fontSize: 12, cursor: 'pointer' }}
                      >
                        戻る
                      </button>
                    </div>
                  </div>
                ) : (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                      <span style={{ fontSize: 13, color: '#888' }}>{formatDate(s.date)}</span>
                      <span style={{
                        fontSize: 11, padding: '2px 8px', borderRadius: 10,
                        background: modeBg(s.mode), color: modeColor(s.mode),
                      }}>
                        {modeLabel(s.mode)}
                      </span>
                      <span style={{ fontSize: 14, fontWeight: 600, fontFamily: 'monospace', color: '#333' }}>
                        {formatTime(s.duration)}
                      </span>
                    </div>
                    <button
                      onClick={() => setConfirmId(s.id)}
                      style={{ padding: '4px 12px', background: 'transparent', color: '#ccc', border: '1px solid #e8e8e8', borderRadius: 6, fontSize: 12, cursor: 'pointer' }}
                    >
                      削除
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Add manual time */}
      <div style={{
        background: '#fff',
        borderRadius: 16,
        padding: '20px 24px',
        boxShadow: '0 2px 12px rgba(0,0,0,0.07)',
      }}>
        <h2 style={{ fontSize: 15, fontWeight: 700, color: '#444', marginBottom: 4 }}>時間を手動追加</h2>
        <p style={{ fontSize: 12, color: '#aaa', marginBottom: 16 }}>記録し忘れた時間を最大20分まで追加できます</p>
        <form onSubmit={handleAdd} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div>
            <label style={editLabel}>日付</label>
            <input
              type="date"
              value={manualDate}
              max={toDateStr(new Date())}
              onChange={e => { setManualDate(e.target.value); setAddResult(null) }}
              required
              style={editInput}
            />
          </div>
          <div>
            <label style={editLabel}>追加時間：<strong style={{ color: '#4f7cff' }}>{manualMin} 分</strong></label>
            <input
              type="range"
              min={1}
              max={20}
              value={manualMin}
              onChange={e => { setManualMin(Number(e.target.value)); setAddResult(null) }}
              style={{ width: '100%', marginTop: 6 }}
            />
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: '#bbb', marginTop: 2 }}>
              <span>1分</span><span>20分</span>
            </div>
          </div>
          {addResult === 'ok' && (
            <p style={{ fontSize: 13, color: '#34c97e', background: '#f0fdf8', borderRadius: 6, padding: '8px 12px', margin: 0 }}>
              追加しました
            </p>
          )}
          {addResult === 'error' && (
            <p style={{ fontSize: 13, color: '#ee5a24', background: '#fff5f2', borderRadius: 6, padding: '8px 12px', margin: 0 }}>
              追加に失敗しました。再度お試しください。
            </p>
          )}
          <button
            type="submit"
            disabled={adding}
            style={{
              padding: '11px 0',
              background: adding ? '#a0b4ff' : '#4f7cff',
              color: '#fff',
              border: 'none',
              borderRadius: 8,
              fontWeight: 700,
              fontSize: 15,
              cursor: adding ? 'not-allowed' : 'pointer',
            }}
          >
            {adding ? '追加中...' : '追加する'}
          </button>
        </form>
      </div>

    </div>
  )
}

const editLabel = {
  fontSize: 13,
  fontWeight: 600,
  color: '#555',
  display: 'block',
  marginBottom: 5,
}

const editInput = {
  width: '100%',
  padding: '10px 12px',
  border: '1.5px solid #e0e0e0',
  borderRadius: 8,
  fontSize: 14,
  outline: 'none',
  boxSizing: 'border-box',
}
