import type { DatasetTargetDietary } from './types.js';

export function dishPrompt(name: string, dietary?: DatasetTargetDietary) {
  const dish = name.trim().replace(/\s+/g, ' ');
  if (!dish) return '';
  const detail = dietary && dietary !== 'unknown' && dietary !== 'mixed' ? ` (${dietary})` : '';
  return `Create a realistic menu photo of ${dish}${detail}. Center the whole dish in soft daylight on a plain background. No text, logos or watermarks.`;
}
