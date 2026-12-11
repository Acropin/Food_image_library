/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import sharp from 'sharp';
import type { MlInspectionResult } from '../images/types.js';

/**
 * Structural fallback used when the vision service is unavailable. It can reject
 * unreadable, undersized, or nearly blank files, but cannot identify food.
 */
async function fallbackCvInspection(
  buffer: Buffer
): Promise<MlInspectionResult> {
  const now = new Date().toISOString();
  try {
    const meta = await sharp(buffer).metadata();
    const stats = await sharp(buffer).stats();

    // Check 1: Image dimension and channel health
    if (!meta.width || !meta.height || meta.width < 100 || meta.height < 100) {
      return {
        verificationLevel: 'structural-check',
        isFood: null,
        matchesTargetDish: null,
        detectedDish: 'Corrupt / Undersized Image',
        antiCorruptionPassed: false,
        rejectionReason: 'Image dimensions are below the minimum 100 × 100 pixel requirement.',
        reasoning: 'Buffer dimensions failed basic structural checks.',
        modelUsed: 'sharp-structural-checks-v1',
        inspectedAt: now,
      };
    }

    // Check 2: Color channel variance (detect blank, solid color, or single-hue corrupt frames)
    const channelStdDevs = stats.channels.map((c) => c.stdev);
    const avgStdDev = channelStdDevs.reduce((a, b) => a + b, 0) / channelStdDevs.length;

    if (avgStdDev < 8) {
      return {
        verificationLevel: 'structural-check',
        isFood: null,
        matchesTargetDish: null,
        detectedDish: 'Blank or Solid Color Pattern',
        antiCorruptionPassed: false,
        rejectionReason: 'Image is almost entirely one color and does not pass the structural image check.',
        reasoning: `Channel standard deviation too low (${avgStdDev.toFixed(1)} < 8.0).`,
        modelUsed: 'sharp-structural-checks-v1',
        inspectedAt: now,
      };
    }

    return {
      verificationLevel: 'structural-check',
      isFood: null,
      matchesTargetDish: null,
      detectedDish: 'Not evaluated without a vision model',
      antiCorruptionPassed: true,
      reasoning: `Basic image structure passed (average channel deviation ${avgStdDev.toFixed(1)}); food, dish match, and visual quality have not been evaluated. Human review is required.`,
      modelUsed: 'sharp-structural-checks-v1',
      inspectedAt: now,
    };
  } catch (err) {
    return {
      verificationLevel: 'structural-check',
      isFood: null,
      matchesTargetDish: null,
      detectedDish: 'Unreadable Buffer',
      antiCorruptionPassed: false,
      rejectionReason: `Image buffer failed binary validation: ${err instanceof Error ? err.message : String(err)}`,
      modelUsed: 'sharp-structural-checks-v1',
      inspectedAt: now,
    };
  }
}

/**
 * Inspect food image buffer using local Sharp structural anti-corruption checks.
 * Blocks corrupt uploads, undersized frames, and blank/solid-color images.
 */
export async function inspectFoodImageWithMl(
  imageBuffer: Buffer,
  _targetDish: string,
  _targetSlug?: string
): Promise<MlInspectionResult> {
  return fallbackCvInspection(imageBuffer);
}
