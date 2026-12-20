import type { DatasetTargetDietary } from './types.js';

export function dishPrompt(name: string, dietary?: DatasetTargetDietary) {
  const dish = name.trim().replace(/\s+/g, ' ');
  if (!dish) return '';
  const detail = dietary && dietary !== 'unknown' && dietary !== 'mixed' ? ` (${dietary})` : '';
  return `Create a realistic menu photo of ${dish}${detail}. Center the whole dish in soft daylight on a plain background. No text, logos or watermarks.`;
}

// Build the long prompt only for the selected dish, never for every inventory row.
export function fullDishPrompt(name: string) {
  const dish = name.trim().replace(/\s+/g, ' ');
  if (!dish) return '';
  return `# Acropin – Professional Food Image Generation Prompt

Create an ultra-realistic, high-quality commercial restaurant menu photograph of **${dish}**.

### 1. Image Dimensions and Quality
- Output resolution: **960 × 960 pixels (minimum 960 px width and 960 px height)**.
- Aspect ratio: **1:1 (perfect square)**.
- Generate at the highest available native resolution.
- Never stretch or distort the image to achieve the required dimensions.
- High-resolution, sharp details, natural textures and professional photographic quality.
- Suitable for commercial restaurant menus and mobile-first food ordering applications.

### 2. Food Accuracy and Authenticity
- Accurately represent the actual named dish.
- Preserve its authentic ingredients, preparation style, shape, proportions, colours and cooking characteristics.
- Make the food look freshly prepared, appetising and realistic.
- Show natural food textures, realistic sauces, ingredients and cooking details.
- Do not add unrelated ingredients, excessive garnishes or decorative elements that do not traditionally belong to the dish.
- Avoid exaggerated gloss, artificial textures, plastic-looking food or unnaturally perfect arrangements.

### 3. Subject Placement and Composition
- Place the complete dish precisely in the centre of the square composition.
- Keep the entire plate, bowl or serving container visible.
- The food should be the clear primary subject, occupying approximately 70–80% of the image area.
- Maintain balanced and consistent spacing around the subject.
- Leave approximately 10% safe space around the outer edges.
- Never crop the plate, bowl, important ingredients or any essential part of the dish.
- Keep important food details away from the image boundaries.

### 4. Background and Lighting
- Use a clean, natural and uncluttered background.
- Prefer a subtle neutral tabletop or restaurant-style surface.
- Use soft natural daylight with realistic shadows and balanced exposure.
- Maintain true-to-life food colours without excessive saturation or artificial colour grading.
- Keep the background visually simple so attention remains entirely on the food.
- Avoid distracting props, unnecessary decorations or busy backgrounds.

### 5. Photography Style
- Authentic professional restaurant food photography.
- Realistic camera perspective and natural depth.
- Crisp focus on the complete serving.
- Realistic highlights, shadows and food textures.
- Natural photographic imperfections where appropriate.
- The final result must look like an actual photograph captured by a professional food photographer, not an AI-generated illustration or synthetic 3D render.

### 6. Strict Restrictions
- No text, typography, captions or labels.
- No restaurant names, branding or logos.
- No watermarks, signatures or borders.
- No collages, multiple views or split compositions.
- No people, hands or unrelated objects.
- No cartoon, painting, CGI, illustration or artificial-looking food.

### Final Objective
Produce one authentic, commercially usable, visually appealing food photograph that allows customers to immediately recognise ${dish}.

The complete serving must be centred, clearly visible and safely positioned within the square frame. Prioritise food authenticity, natural photographic appearance, clean composition and consistent quality across the entire Acropin Food Image Library.`;
}
