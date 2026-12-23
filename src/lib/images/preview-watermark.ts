import { badgePng } from './preview-badge.js';

export function previewWatermark(): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(badgePng), (character) => character.charCodeAt(0));
}

// Includes transparent padding on the top and left. Fit extreme aspect ratios too.
export function previewWatermarkWidth(imageWidth: number, imageHeight: number): number {
  return Math.max(1, Math.min(72, Math.round(imageWidth / 8), Math.floor(imageHeight / 3)));
}
