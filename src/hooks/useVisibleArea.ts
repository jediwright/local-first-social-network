/**
 * useVisibleArea.ts — keep the app inside the part of the screen that is visible
 *
 * On a phone the on-screen keyboard covers the page without resizing it, and
 * iOS slides the page up to show the focused box. Following the visual viewport
 * keeps the top bar and the conversation on screen above the keyboard.
 * While the user is zoomed in, the last size is kept.
 */

import { useEffect, useState } from 'react'

const KEYBOARD_MIN = 150 // px; browser toolbars are shorter than this

export function useVisibleArea() {
  const [area, setArea] = useState<{ top: number, height: number, keyboardOpen: boolean } | null>(null)

  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const update = () => {
      if (vv.scale > 1.01) return
      const typing = !!document.activeElement?.matches('input, textarea')
      const covered = document.documentElement.clientHeight - vv.height > KEYBOARD_MIN
      const next = {
        top: covered ? Math.max(0, Math.round(vv.offsetTop)) : 0, // iOS can keep an old offset after closing
        height: Math.round(vv.height),
        keyboardOpen: typing && covered,
      }
      setArea(prev => prev && prev.top === next.top && prev.height === next.height
        && prev.keyboardOpen === next.keyboardOpen ? prev : next)
    }
    update()
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    return () => {
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
    }
  }, [])

  return area
}
