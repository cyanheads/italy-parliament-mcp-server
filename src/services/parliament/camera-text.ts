/** @fileoverview Decode character references in Camera display literals. */

import { decodeHTMLStrict } from 'entities';

/** Camera sometimes escapes an already encoded title or description. */
export function cameraText(value: string): string {
  let text = value;
  while (text.includes('&')) {
    // Collapse successive encodings of the opening ampersand in one pass.
    const decoded = decodeHTMLStrict(text.replace(/&(?:(?:amp|AMP|#0*38|#[xX]0*26);)+/gu, '&'));
    if (decoded === text) break;
    text = decoded;
  }
  return text.trim();
}
