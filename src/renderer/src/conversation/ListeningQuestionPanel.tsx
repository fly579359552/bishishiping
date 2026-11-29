import { Camera, ScanLine } from 'lucide-react'
import { useConversationStore } from '@/lib/store/conversation'
import { Switch } from '@/components/ui/switch'
import { useSettingsStore } from '@/lib/store/settings'
import { useShortcutsStore } from '@/lib/store/shortcuts'
import ShortcutRenderer from '@/components/ShortcutRenderer'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import type { AudioQuestionType } from '../../../shared/conversation'
import speakingTaskPrompt from '@/lib/store/prompts/speaking-task.md?raw'

export function ListeningQuestionPanel() {
  const question = useConversationStore((state) => state.question)
  const model = useSettingsStore(
    (state) => state.apiProfiles.find((profile) => profile.id === state.screenshotProfileId)?.model
  )
  const captureKey = useShortcutsStore((state) => state.shortcuts.captureListeningQuestion?.key)
  const toggleTypeKey = useShortcutsStore((state) => state.shortcuts.toggleAudioQuestionType?.key)
  const nextQuestionKey = useShortcutsStore((state) => state.shortcuts.nextAudioQuestion?.key)
  const hideShortcutHints = useSettingsStore((state) => state.hideShortcutHints)

  return (
    <section className="shrink-0 border-b border-app-border px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex cursor-pointer items-center gap-2">
          <Switch
            aria-label="听力/口语作答"
            checked={question.enabled}
            onCheckedChange={(enabled) => void window.api.setListeningQuestionMode(enabled)}
          />
          听力/口语作答
        </label>
        {!question.enabled ? (
          <span className="text-app-muted-fg">开启后结合截图与语音转录作答，切换会开始新对话</span>
        ) : (
          <>
            <Select
              value={question.type}
              onValueChange={(value) =>
                void window.api.setAudioQuestionType(value as AudioQuestionType, speakingTaskPrompt)
              }
            >
              <SelectTrigger aria-label="音频题型" className="h-7 w-32 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="listening">听力选择题</SelectItem>
                <SelectItem value="speaking">口语陈述</SelectItem>
              </SelectContent>
            </Select>
            {!hideShortcutHints && toggleTypeKey && (
              <ShortcutRenderer shortcut={toggleTypeKey} className="text-xs" />
            )}
            <button
              className="flex cursor-pointer items-center gap-1 disabled:opacity-50"
              disabled={question.capturing}
              onClick={() => void window.api.captureListeningQuestion()}
            >
              <Camera className="size-3.5" />
              {question.capturing ? '正在截取…' : question.image ? '重截题目' : '截取题目'}
              {captureKey && <ShortcutRenderer shortcut={captureKey} className="text-xs" />}
            </button>
            <button
              className="flex cursor-pointer items-center gap-1 disabled:opacity-50"
              disabled={question.capturing}
              onClick={() => void window.api.captureListeningQuestion(true)}
            >
              <ScanLine className="size-3.5" />
              框选题目
            </button>
            <button
              className="cursor-pointer disabled:opacity-50"
              disabled={question.capturing}
              onClick={() => void window.api.nextListeningQuestion()}
            >
              下一题
              {!hideShortcutHints && nextQuestionKey && (
                <ShortcutRenderer shortcut={nextQuestionKey} className="ml-1 text-xs" />
              )}
            </button>
            <span className="text-app-muted-fg">
              截图模型{model ? ` · ${model}` : ' · 请先在设置中配置'}
            </span>
          </>
        )}
      </div>
      {question.enabled && (
        <div className="mt-2 flex items-center gap-3 text-app-muted-fg">
          {question.image && (
            <img
              className="max-h-20 max-w-48 rounded border border-app-border object-contain"
              src={`data:image/png;base64,${question.image}`}
              alt="本题截图"
            />
          )}
          <p>
            {question.type === 'speaking'
              ? '切换后自动监听读出的题目，也可截取话题；结合题目生成准备提纲与约两分钟的英文参考回答。'
              : question.image
                ? '题目已就绪。'
                : '先截取题干和选项，再开始播放本题音频。'}
            {question.type === 'speaking'
              ? '新回答会追加到下方，上翻可看历史。下一题重置作答上下文，保留历史回答并继续监听。'
              : '自动时随转录更新，手动时听完按「出提示」。下一题重置本题内容，监听继续。'}
          </p>
        </div>
      )}
    </section>
  )
}
