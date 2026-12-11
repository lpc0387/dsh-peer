// A QR code for the one line that joins a device to the room.
//
// The generator is vendored (MIT, Kazuhiko Arase) rather than fetched at runtime: the panel has
// to work on a machine with no network, and a QR that silently fails is worse than none.
import { qrcode } from './vendor/qrcode.mjs'

/**
 * The matrix for one payload. Version 0 lets the encoder pick the smallest code that fits;
 * level M survives a phone camera at an angle without turning the code into a wall of squares.
 */
export function qrMatrix(text) {
  const code = qrcode(0, 'M')
  code.addData(String(text))
  code.make()
  const count = code.getModuleCount()
  const rows = []
  for (let row = 0; row < count; row += 1) {
    const cells = []
    for (let col = 0; col < count; col += 1) cells.push(code.isDark(row, col))
    rows.push(cells)
  }
  return { count, rows }
}

/** The same code as an SVG string, ready to drop into the panel. */
export function qrSvg(text, { cellSize = 4, margin = 2 } = {}) {
  const code = qrcode(0, 'M')
  code.addData(String(text))
  code.make()
  return code.createSvgTag({ cellSize, margin, scalable: true })
}
