import { app, ipcMain } from 'electron'
import type { ModelMessage } from 'ai'
import { getHintStream, getSolutionStream, getSpeakingStream } from './ai'
import { takeScreenshot } from './take-screenshot'
import { settings, getModeProfile, onSettingsChanged } from './settings'
import { saveConversation, saveConversationSync } from './save-conversation'
import { consumeStream, extractErrorMessage } from './stream'
import { isTranscriptionRunning, onConversationSentence, onTranscriptionEnd } from './transcription'
import { markMobileDirty, registerMobileSource } from './mobile-sync'
import { isSpeakingCue } from '../shared/speaking-cues'
import {
  countMeaningfulChars,
  type ConversationSnapshot,
  type ListeningQuestion,
  type AudioQuestionType,
  type HintCard,
  type Utterance
} from '../shared/conversation'

/**
 * 对话模式: what the other side of a call says, sentence by sentence, and the
 * hints written for it. Main owns both so that leaving the page (for the
 * settings, say) loses nothing; the renderer asks for a snapshot when it comes
 * back and follows the events after that.
 *
 * Hints are asked for in two ways:
 * - automatically, when a sentence ends (`conversationHintMode: 'auto'`). The
 *   request goes out at once rather than after a grace period; if the other
 *   side turns out to still be talking, the hint is withdrawn (`waiting`) and
 *   written again into the same card once they finish.
 * - by the shortcut or the button, in either mode: it covers everything not yet
 *   hinted, including a sentence still being spoken, or rewrites the last hint
 *   when nothing new was said.
 */

/** How much earlier conversation goes along as context, whichever runs out first */
const CONTEXT_UTTERANCES = 20
const CONTEXT_CHARS = 1500

/**
 * The 外部知识库 searches with the sentences a hint is for; shorter than this
 * (「那它呢？」) and the sentence before goes along, so there is something to find
 */
const SHORT_QUERY_CHARS = 20

/** The phones get the latest hints and what they answer, not the whole call */
const MOBILE_HINTS = 20
const MOBILE_UTTERANCES = 60

/** How long changes gather before the record on disk is rewritten */
const SAVE_DELAY = 1500

let utterances: Utterance[] = []
let hints: HintCard[] = []
let nextUtteranceId = 1
let nextHintId = 1
/** The last utterance some hint has covered; later ones are still unanswered */
let hintedUpTo = 0
/** When the first sentence was heard; the saved record is named after it */
let startedAt = 0
let saveTimer: NodeJS.Timeout | null = null
/** The last save failed and the user was told; not again until one succeeds */
let saveFailed = false
let question: ListeningQuestion = {
  enabled: false,
  type: 'listening',
  image: null,
  capturing: false
}
let captureGeneration = 0
let questionTranscriptRevision = 0
let answeredQuestionRevision = 0
let questionFromId = 1
let answeredSpeakingTranscript = ''
let speakingSystemPrompt = ''
/** Discard the rest of a sentence already in progress when the user changes questions. */
let discardSentence = false

interface HintStream {
  controller: AbortController
  startedAt: number
}

/** Streams in flight, by card id: a new question may arrive while an earlier hint is still being written */
const streams = new Map<number, HintStream>()

/**
 * Bumped every time a card is (re)started, so a stream that lost its card to a
 * newer request, or to a cleared conversation, never writes to it again. Never
 * reset: card ids start over after a clear.
 */
const generations = new Map<number, number>()

/** Tell the page, and the phones; every change to the conversation goes through here */
function send(channel: string, ...args: unknown[]) {
  markMobileDirty()
  const mainWindow = global.mainWindow
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, ...args)
  }
}

function publishUtterance(utterance: Utterance) {
  send('conversation-utterance', { ...utterance })
  scheduleSave()
}

function publishHint(card: HintCard) {
  send('conversation-hint', { ...card })
  scheduleSave()
}

/**
 * Rewrite the record on disk shortly. Changes come in bursts (a sentence is
 * revised word by word), and one write covers them all.
 */
function scheduleSave() {
  if (saveTimer || !settings.conversationAutoSave) return
  saveTimer = setTimeout(saveNow, SAVE_DELAY)
}

function saveNow() {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = null
  if (!settings.conversationAutoSave) return
  saveConversation({ startedAt, utterances, hints }).then(
    () => {
      saveFailed = false
    },
    (error) => {
      console.error('Failed to save the conversation:', error)
      if (!saveFailed) send('conversation-notice', '对话记录保存失败，请检查设置里的保存目录')
      saveFailed = true
    }
  )
}

function minChars(): number {
  return settings.conversationMinChars || 1
}

/** The sentence the recogniser is still revising, if any */
function openUtterance(): Utterance | undefined {
  const last = utterances.at(-1)
  return last && !last.final ? last : undefined
}

function waitingCard(): HintCard | undefined {
  return hints.find((card) => card.status === 'waiting')
}

/** Cut a card's stream short; whoever does so updates the card */
function stopStream(cardId: number) {
  streams.get(cardId)?.controller.abort()
  streams.delete(cardId)
}

function handleSentence(text: string, final: boolean) {
  if (discardSentence) {
    if (final) discardSentence = false
    return
  }
  let utterance = openUtterance()
  if (!utterance) {
    // The recogniser reports silence as an empty sentence; nothing to show
    if (!text.trim()) return
    utterance = { id: nextUtteranceId++, text, final }
    utterances.push(utterance)
    startedAt ||= Date.now()
  } else {
    utterance.text = text
    utterance.final = final
  }
  if (question.enabled) ++questionTranscriptRevision

  if (final && !utterance.text.trim()) {
    utterances.pop()
    send('conversation-utterance-removed', utterance.id)
    scheduleSave()
    // What withdrew a hint came to nothing: write it for what it had
    const waiting = waitingCard()
    if (waiting) void startHint(waiting, waiting.fromId, waiting.toId, 'auto')
    return
  }
  publishUtterance(utterance)

  if (final) onSentenceFinished(utterance)
  else onSentenceGrowing(utterance)
}

/**
 * The other side kept talking while an automatic hint for their previous
 * sentence was being written: it answers half a question, so it is withdrawn
 * and written again once they finish (see `onSentenceFinished`).
 */
function onSentenceGrowing(utterance: Utterance) {
  // Oral answers are independent messages; later speech must not withdraw an earlier answer.
  if (question.enabled && question.type === 'speaking') return
  if (settings.conversationHintMode !== 'auto') return
  if (countMeaningfulChars(utterance.text) < minChars()) return
  for (const card of hints) {
    if (card.source !== 'auto' || card.status !== 'streaming' || utterance.id <= card.toId) continue
    stopStream(card.id)
    card.status = 'waiting'
    card.text = ''
    card.reasoning = ''
    card.latencyMs = undefined
    publishHint(card)
  }
}

function onSentenceFinished(utterance: Utterance) {
  if (question.enabled) {
    if (question.type === 'speaking' && isSpeakingCue(utterance.text)) return
    if (
      waitingCard() ||
      (settings.conversationHintMode === 'auto' &&
        countMeaningfulChars(utterance.text) >= minChars())
    ) {
      requestListeningAnswer('auto')
    }
    return
  }
  // A withdrawn hint was promised: finish it whatever the mode is by now
  const waiting = waitingCard()
  if (waiting) {
    void startHint(waiting, waiting.fromId, utterance.id, 'auto')
    return
  }
  if (settings.conversationHintMode !== 'auto') return
  if (utterance.id <= hintedUpTo) return
  // 「好的」「嗯」: nothing to answer. The sentences skipped here still go along
  // with the next hint, as part of what it covers
  if (countMeaningfulChars(utterance.text) < minChars()) return
  void startHint(createCard(hintedUpTo + 1, utterance.id), hintedUpTo + 1, utterance.id, 'auto')
}

function createCard(fromId: number, toId: number): HintCard {
  const card: HintCard = {
    id: nextHintId++,
    fromId,
    toId,
    source: 'auto',
    questionType: question.enabled ? question.type : undefined,
    status: 'streaming',
    text: '',
    reasoning: ''
  }
  hints.push(card)
  return card
}

/**
 * The request for one hint: earlier sentences as context, then the ones the
 * hint is for. `previous` asks for a different take on an earlier hint.
 */
function questionTranscript(toId = Infinity): string {
  return utterances
    .filter(
      (u) =>
        u.id >= questionFromId &&
        u.id <= toId &&
        u.text.trim() &&
        (question.type !== 'speaking' || !isSpeakingCue(u.text))
    )
    .map((u) => u.text)
    .join('\n')
}

function buildMessages(fromId: number, toId: number, previous?: string): ModelMessage[] {
  if (question.enabled && (question.image || question.type === 'speaking')) {
    const transcript = questionTranscript(toId)
    const instruction =
      question.type === 'speaking'
        ? '请结合本题话题截图与题目转录，给出英语口语陈述的准备提纲和完整英文参考回答。'
        : '请解答截图中的英语听力题。结合题干、选项和下方本题的语音转录，先给出答案字母及选项内容，再简要说明听力原文依据。转录可能有误差；内容尚不足以确定答案时，请说明还缺少什么，不要猜测。后续转录到来时根据完整内容更新答案。'
    return [
      {
        role: 'user',
        content: [
          ...(question.image
            ? [{ type: 'image' as const, image: `data:image/png;base64,${question.image}` }]
            : []),
          {
            type: 'text',
            text: `${instruction}\n\n【本题${question.type === 'speaking' ? '题目' : '听力'}转录】\n${transcript || '暂无语音转录，请依据话题截图作答。'}`
          }
        ]
      }
    ]
  }
  const context: string[] = []
  let chars = 0
  const earlier = utterances.filter((u) => u.id < fromId && u.text.trim())
  // Most recent first, until the budget runs out
  for (let i = earlier.length - 1; i >= 0 && context.length < CONTEXT_UTTERANCES; i--) {
    chars += earlier[i].text.length
    if (chars > CONTEXT_CHARS && context.length > 0) break
    context.unshift(earlier[i].text)
  }

  const focus = utterances.filter((u) => u.id >= fromId && u.id <= toId && u.text.trim())
  const unfinished = focus.length > 0 && !focus[focus.length - 1].final

  const parts: string[] = []
  if (context.length > 0) parts.push(`【之前对方说过的话】\n${context.join('\n')}`)
  parts.push(
    `【对方刚才说的话】${unfinished ? '（还没说完）' : ''}\n${focus.map((u) => u.text).join('\n')}`
  )
  if (previous?.trim()) {
    parts.push(`【上一版提示】\n${previous}\n\n请换一个角度重新给出提示，不要重复上一版。`)
  }
  return [{ role: 'user', content: parts.join('\n\n') }]
}

/** What the 外部知识库 is asked for a hint on `fromId`..`toId`, see `SHORT_QUERY_CHARS` */
function hintQuery(fromId: number, toId: number): string {
  const spoken = utterances.filter(
    (u) =>
      u.id <= toId &&
      u.text.trim() &&
      (!question.enabled ||
        (u.id >= questionFromId && (question.type !== 'speaking' || !isSpeakingCue(u.text))))
  )
  const focus = spoken.filter((u) => u.id >= fromId).map((u) => u.text.trim())
  const before = spoken.filter((u) => u.id < fromId).at(-1)
  if (before && focus.join('').length < SHORT_QUERY_CHARS) focus.unshift(before.text.trim())
  return focus.join('\n')
}

/** Write (or rewrite) `card` for utterances `fromId`..`toId` */
async function startHint(
  card: HintCard,
  fromId: number,
  toId: number,
  source: HintCard['source'],
  previous?: string
): Promise<void> {
  stopStream(card.id)
  Object.assign(card, {
    fromId,
    toId,
    source,
    status: 'streaming',
    text: '',
    reasoning: '',
    error: undefined,
    latencyMs: undefined
  } satisfies Partial<HintCard>)
  hintedUpTo = Math.max(hintedUpTo, toId)
  if (question.enabled) answeredQuestionRevision = questionTranscriptRevision
  if (question.enabled && question.type === 'speaking')
    answeredSpeakingTranscript = questionTranscript(toId)
  publishHint(card)

  const profileMode = question.enabled ? 'screenshot' : 'conversation'
  const profile = getModeProfile(profileMode)
  if (!profile.apiKey || (question.enabled && question.image && profile.vision === false)) {
    card.status = 'error'
    card.error = question.enabled
      ? '音频题需要截图模式使用的 AI 配置填写 API Key；带截图时需支持图片，请到「设置 → 截图模式」选择'
      : '对话模式使用的 AI 配置未填写 API Key，请到「设置 → AI 模型」填写'
    publishHint(card)
    return
  }

  const generation = (generations.get(card.id) ?? 0) + 1
  generations.set(card.id, generation)
  const stream: HintStream = { controller: new AbortController(), startedAt: Date.now() }
  streams.set(card.id, stream)
  const messages = buildMessages(fromId, toId, previous)
  const query = hintQuery(fromId, toId)
  const createStream = question.enabled ? getSolutionStream : getHintStream
  const speaking = question.enabled && question.type === 'speaking'
  const outcome = await consumeStream(
    (signal) =>
      speaking
        ? getSpeakingStream(messages, speakingSystemPrompt, signal, query)
        : createStream(messages, signal, query),
    stream.controller,
    (chunk) => {
      if (chunk.kind === 'reasoning') {
        // Kept on the card and shipped with its next publish; reasoning is not
        // streamed per-chunk the way the hint text is
        card.reasoning += chunk.delta
        return
      }
      card.latencyMs ??= Date.now() - stream.startedAt
      card.text += chunk.delta
      send('conversation-hint-chunk', card.id, chunk.delta)
    }
  )
  // A newer request took the card over, or the conversation was cleared
  if (generations.get(card.id) !== generation) return
  streams.delete(card.id)
  // Stopped by the user or withdrawn because the other side kept talking:
  // whoever aborted it has already updated the card
  if (outcome.status === 'aborted') return
  if (outcome.status === 'failed') {
    console.error('Error streaming hint:', outcome.error)
    card.status = 'error'
    card.error = extractErrorMessage(outcome.error)
    publishHint(card)
    return
  }
  card.status = 'done'
  publishHint(card)
}

/**
 * The shortcut / button: a hint now. Brings the card being written (or waiting)
 * up to date, else opens one for everything not yet hinted, else rewrites the
 * last hint.
 */
export function requestHint(): void {
  if (question.enabled) {
    requestListeningAnswer('manual')
    return
  }
  const latest = utterances.at(-1)
  const current = [...hints]
    .reverse()
    .find((card) => card.status === 'streaming' || card.status === 'waiting')

  if (current) {
    const toId = Math.max(current.toId, latest?.id ?? 0)
    // Already writing exactly this; starting over would only lose what is there
    if (current.status === 'streaming' && toId === current.toId) return
    void startHint(current, current.fromId, toId, 'manual')
    return
  }
  if (latest && latest.id > hintedUpTo) {
    void startHint(createCard(hintedUpTo + 1, latest.id), hintedUpTo + 1, latest.id, 'manual')
    return
  }
  const last = hints.at(-1)
  if (last) {
    void startHint(last, last.fromId, last.toId, 'manual', last.text)
    return
  }
  send('conversation-notice', '还没有识别到对方说话')
}

/** Stop every hint being written, and give up on the withdrawn ones */
export function stopHints(): void {
  if (question.capturing) {
    ++captureGeneration
    question.capturing = false
    publishQuestion()
  }
  for (const card of hints) {
    if (card.status === 'streaming') {
      stopStream(card.id)
      card.status = 'stopped'
      publishHint(card)
    } else if (card.status === 'waiting') {
      card.status = 'stopped'
      publishHint(card)
    }
  }
}

export function clearConversation(): void {
  if (question.enabled) discardSentence ||= openUtterance() !== undefined
  ++captureGeneration
  question = { enabled: question.enabled, type: question.type, image: null, capturing: false }
  questionTranscriptRevision = 0
  answeredQuestionRevision = 0
  questionFromId = 1
  answeredSpeakingTranscript = ''
  for (const id of [...streams.keys()]) stopStream(id)
  // The last changes still go into this conversation's file; the next one gets its own
  if (saveTimer) saveNow()
  utterances = []
  hints = []
  nextUtteranceId = 1
  nextHintId = 1
  hintedUpTo = 0
  startedAt = 0
  send('conversation-cleared')
  publishQuestion()
}

function publishQuestion() {
  send('conversation-question', { ...question })
}

function requestListeningAnswer(source: HintCard['source']) {
  if ((question.type === 'listening' && !question.image) || question.capturing) {
    if (source === 'manual') send('conversation-notice', '请先截取当前题目，再结合听力作答')
    return
  }
  const latest = utterances.at(-1)
  if (!questionTranscript() && !(question.type === 'speaking' && question.image)) {
    if (source === 'manual')
      send(
        'conversation-notice',
        question.type === 'speaking'
          ? '还没有话题，请开始监听题目或截取话题截图'
          : '题目已截取，请开始监听并播放本题音频'
      )
    return
  }
  startedAt ||= Date.now()
  const toId = Math.max(latest?.id ?? 0, questionFromId - 1)
  const previous = hints.at(-1)
  const reuse =
    question.type === 'listening' &&
    previous?.questionType === 'listening' &&
    previous.fromId >= questionFromId
  const card = reuse ? previous : createCard(questionFromId, toId)
  void startHint(card, questionFromId, toId, source)
}

export function setListeningQuestionMode(enabled: boolean) {
  if (enabled === question.enabled) return
  discardSentence ||= openUtterance() !== undefined
  clearConversation()
  question.enabled = enabled
  publishQuestion()
  if (enabled && question.type === 'speaking' && !isTranscriptionRunning('conversation')) {
    send('conversation-start-listening')
  }
}

export function setAudioQuestionType(type: AudioQuestionType, systemPrompt = '') {
  if (!question.enabled || type === question.type) return
  stopHints()
  question.type = type
  speakingSystemPrompt = type === 'speaking' ? systemPrompt : ''
  publishQuestion()
  if (!isTranscriptionRunning('conversation')) {
    send('conversation-start-listening')
  }
  if (question.enabled && settings.conversationHintMode === 'auto') requestListeningAnswer('auto')
}

export function toggleAudioQuestionType(systemPrompt: string): AudioQuestionType {
  const type = !question.enabled || question.type === 'listening' ? 'speaking' : 'listening'
  if (!question.enabled) setListeningQuestionMode(true)
  setAudioQuestionType(type, systemPrompt)
  send('conversation-notice', type === 'speaking' ? '已切换到口语陈述' : '已切换到听力选择题')
  return type
}

export function nextAudioQuestion(): Promise<void> | undefined {
  if (!question.enabled) return
  const captureNext = question.type === 'listening' || question.image !== null
  const keepHistory =
    question.type === 'speaking' || hints.some((card) => card.questionType === 'speaking')
  if (keepHistory) {
    stopHints()
    const unfinished = openUtterance()
    if (unfinished) {
      discardSentence = true
      unfinished.final = true
      publishUtterance(unfinished)
    }
    ++captureGeneration
    question = { ...question, image: null, capturing: false }
    questionFromId = nextUtteranceId
    questionTranscriptRevision = 0
    answeredQuestionRevision = 0
    answeredSpeakingTranscript = ''
    publishQuestion()
  } else {
    clearConversation()
  }
  return captureNext ? captureListeningQuestion() : undefined
}

/** A final sentence may have arrived while capture temporarily deferred automatic answers. */
function resumeListeningAnswer() {
  const pending =
    question.type === 'speaking'
      ? questionTranscript() !== answeredSpeakingTranscript
      : questionTranscriptRevision > answeredQuestionRevision
  if (waitingCard() || (settings.conversationHintMode === 'auto' && pending)) {
    requestListeningAnswer('auto')
  }
}

export async function captureListeningQuestion(
  capture: () => Promise<string | null | void> = takeScreenshot
): Promise<void> {
  if (!question.enabled || question.capturing) return
  const generation = ++captureGeneration
  question.capturing = true
  publishQuestion()
  try {
    const image = await capture()
    if (generation !== captureGeneration) return
    question.capturing = false
    if (image) {
      stopHints()
      question.image = image
    }
    publishQuestion()
    if (!image) {
      if (capture === takeScreenshot)
        send('conversation-notice', '未能截取题目，请重试或使用框选题目')
      resumeListeningAnswer()
      return
    }
    if (settings.conversationHintMode === 'auto') requestListeningAnswer('auto')
  } catch (error) {
    if (generation !== captureGeneration) return
    question.capturing = false
    publishQuestion()
    send('conversation-notice', `截取题目失败：${extractErrorMessage(error)}`)
    resumeListeningAnswer()
  }
}

function getSnapshot(): ConversationSnapshot {
  return {
    utterances: utterances.map((u) => ({ ...u })),
    hints: hints.map((card) => ({ ...card })),
    listening: isTranscriptionRunning('conversation'),
    question: { ...question }
  }
}

registerMobileSource('conversation', () => {
  const recent = hints.slice(-MOBILE_HINTS)
  const from = recent[0]?.fromId ?? 0
  return {
    utterances: utterances
      .filter((u) => u.id >= from)
      .slice(-MOBILE_UTTERANCES)
      .map((u) => ({ ...u })),
    hints: recent.map(({ id, fromId, toId, status, text, error }) => ({
      id,
      fromId,
      toId,
      status,
      text,
      error
    }))
  }
})

onConversationSentence(handleSentence)

// Stopping mid-sentence keeps what was heard: the recogniser will not finish it now
onTranscriptionEnd(() => {
  discardSentence = false
  const open = openUtterance()
  if (!open) return
  open.final = true
  publishUtterance(open)
  const waiting = waitingCard()
  if (waiting) void startHint(waiting, waiting.fromId, open.id, 'auto')
})

// Turned on (or pointed at another folder) mid-conversation: save what is there already
onSettingsChanged((previous) => {
  if (!settings.conversationAutoSave) return
  if (
    previous.conversationAutoSave &&
    previous.conversationSaveDir === settings.conversationSaveDir
  ) {
    return
  }
  scheduleSave()
})

// A change still waiting for its save would go down with the process
app.on('will-quit', () => {
  if (!saveTimer) return
  clearTimeout(saveTimer)
  saveTimer = null
  if (settings.conversationAutoSave) saveConversationSync({ startedAt, utterances, hints })
})

ipcMain.handle('conversation:get-snapshot', () => getSnapshot())
ipcMain.handle('conversation:request-hint', () => requestHint())
ipcMain.handle('conversation:stop-hints', () => stopHints())
ipcMain.handle('conversation:clear', () => clearConversation())
ipcMain.handle('conversation:set-question-mode', (_event, enabled: boolean) => {
  setListeningQuestionMode(enabled === true)
})
ipcMain.handle('conversation:set-question-type', (_event, type: unknown, systemPrompt: unknown) => {
  if (type === 'listening' || type === 'speaking') {
    setAudioQuestionType(type, typeof systemPrompt === 'string' ? systemPrompt : '')
  }
})
ipcMain.handle('conversation:toggle-question-type', (_event, systemPrompt: unknown) => {
  return toggleAudioQuestionType(typeof systemPrompt === 'string' ? systemPrompt : '')
})
ipcMain.handle('conversation:next-question', () => nextAudioQuestion())
