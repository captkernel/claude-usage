// Draws the tray icon as a ring meter (filled = usage %) straight into a BGRA
// bitmap, so the tray itself shows how much is used without opening the widget.
'use strict'

const COLORS = {
  normal: [217, 119, 87], // Claude coral (RGB)
  warning: [232, 170, 66],
  critical: [226, 75, 74],
  idle: [150, 150, 150]
}

/** Pure: returns a BGRA Buffer of size*size*4. pct in 0..100, or null = unknown. */
function ringBitmap(size, pct, severity = 'normal') {
  const buf = Buffer.alloc(size * size * 4)
  const c = (size - 1) / 2
  const outer = size / 2 - 0.5
  const inner = outer - Math.max(3, size * 0.2)
  const fg = COLORS[pct == null ? 'idle' : severity] || COLORS.normal
  const track = [110, 110, 110]
  const frac = pct == null ? 0 : Math.max(0, Math.min(1, pct / 100))
  const SS = 4 // supersampling for smooth edges
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let on = 0
      let filled = 0
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS - 0.5 - c
          const py = y + (sy + 0.5) / SS - 0.5 - c
          const r = Math.hypot(px, py)
          if (r > outer || r < inner) continue
          on++
          // angle clockwise from 12 o'clock, 0..1
          let a = Math.atan2(px, -py) / (2 * Math.PI)
          if (a < 0) a += 1
          if (a <= frac) filled++
        }
      }
      if (!on) continue
      const cov = on / (SS * SS)
      const f = filled / on
      const col = [0, 1, 2].map((i) => Math.round(fg[i] * f + track[i] * (1 - f)))
      const alpha = Math.round(255 * cov * (f > 0 ? 1 : 0.55))
      const o = (y * size + x) * 4
      // Skia bitmaps are premultiplied alpha.
      const k = alpha / 255
      buf[o] = Math.round(col[2] * k) // B
      buf[o + 1] = Math.round(col[1] * k) // G
      buf[o + 2] = Math.round(col[0] * k) // R
      buf[o + 3] = alpha
    }
  }
  return buf
}

module.exports = { ringBitmap }
