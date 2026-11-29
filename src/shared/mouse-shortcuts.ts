export const MOUSE_SHORTCUT_LABELS = {
  MouseMiddle: '鼠标中键',
  MouseBack: '鼠标侧键 1',
  MouseForward: '鼠标侧键 2'
} as const

export type MouseShortcut = keyof typeof MOUSE_SHORTCUT_LABELS

export function isMouseShortcut(key: string): key is MouseShortcut {
  return Object.hasOwn(MOUSE_SHORTCUT_LABELS, key)
}
