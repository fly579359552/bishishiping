import { app } from 'electron'
import { createRequire } from 'node:module'
import type { MouseShortcut } from '../shared/mouse-shortcuts'

const WH_MOUSE_LL = 14
const WM_MBUTTONDOWN = 0x0207
const WM_MBUTTONUP = 0x0208
const WM_XBUTTONDOWN = 0x020b
const WM_XBUTTONUP = 0x020c
const MODIFIER_KEYS = [0x10, 0x11, 0x12, 0x5b, 0x5c] // Shift, Ctrl, Alt, left/right Windows

const loadNative = createRequire(import.meta.url)
const bindings = new Map<MouseShortcut, () => void>()
const swallowed = new Set<MouseShortcut>()
let recorder: ((button: MouseShortcut) => (() => void) | undefined) | undefined
let removeHook: (() => void) | undefined

function removeIdleHook() {
  if (bindings.size || recorder || swallowed.size || !removeHook) return
  removeHook()
  removeHook = undefined
}

function installHook() {
  const koffi: typeof import('koffi') = loadNative('koffi')
  const user32 = koffi.load('user32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  const hookProc = koffi.proto('__stdcall', 'intptr_t', ['int', 'uintptr_t', 'void *'])
  const setHook = user32.func('__stdcall', 'SetWindowsHookExW', 'void *', [
    'int',
    koffi.pointer(hookProc),
    'void *',
    'uint32_t'
  ])
  const nextHook = user32.func('intptr_t __stdcall CallNextHookEx(void *, int, uintptr_t, void *)')
  const unhook = user32.func('int __stdcall UnhookWindowsHookEx(void *)')
  const getKeyState = user32.func('int16_t __stdcall GetAsyncKeyState(int)')
  const getModule = kernel32.func('void * __stdcall GetModuleHandleW(const char16_t *)')

  function handleButton(message: number, data: bigint): boolean {
    const released = message === WM_MBUTTONUP || message === WM_XBUTTONUP
    let button: MouseShortcut
    if (message === WM_MBUTTONDOWN || message === WM_MBUTTONUP) {
      button = 'MouseMiddle'
    } else if (message === WM_XBUTTONDOWN || message === WM_XBUTTONUP) {
      // MSLLHOOKSTRUCT.mouseData follows the two 32-bit POINT coordinates.
      const xButton = koffi.decode(data, 8, 'uint32_t') >>> 16
      if (xButton !== 1 && xButton !== 2) return false
      button = xButton === 1 ? 'MouseBack' : 'MouseForward'
    } else {
      return false
    }

    // Swallow the matching release even if the action switched pages or hid the window.
    if (released) {
      if (!swallowed.delete(button)) return false
      setImmediate(removeIdleHook)
      return true
    }
    if (swallowed.has(button)) return true
    if (MODIFIER_KEYS.some((key) => getKeyState(key) < 0)) return false

    const currentRecorder = recorder
    const action = currentRecorder ? currentRecorder(button) : bindings.get(button)
    if (!action) return false
    swallowed.add(button)
    // Leave the low-level hook before invoking application code.
    setImmediate(() => {
      if (currentRecorder ? recorder === currentRecorder : bindings.get(button) === action) {
        action()
      }
    })
    return true
  }

  const callback = koffi.register((code: number, message: number, data: bigint) => {
    if (code === 0 && handleButton(message, data)) return 1
    return nextHook(null, code, message, data)
  }, koffi.pointer(hookProc))
  const handle = setHook(WH_MOUSE_LL, callback, getModule(null), 0)
  if (!handle) {
    koffi.unregister(callback)
    throw new Error('SetWindowsHookExW failed')
  }
  return () => {
    unhook(handle)
    koffi.unregister(callback)
  }
}

function ensureHook(): boolean {
  if (process.platform !== 'win32') return false
  try {
    removeHook ??= installHook()
    return true
  } catch (error) {
    console.warn('Could not start mouse shortcuts:', error)
    return false
  }
}

export function registerMouseShortcut(button: MouseShortcut, action: () => void): boolean {
  if (bindings.has(button) || !ensureHook()) return false
  bindings.set(button, action)
  return true
}

export function unregisterMouseShortcut(button: MouseShortcut) {
  bindings.delete(button)
  setImmediate(removeIdleHook)
}

export function setMouseShortcutRecorder(next: typeof recorder): boolean {
  recorder = next && ensureHook() ? next : undefined
  removeIdleHook()
  return recorder !== undefined
}

app.on('will-quit', () => removeHook?.())
