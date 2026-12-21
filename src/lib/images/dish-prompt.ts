const MASTER_PROMPT = `Create a photorealistic restaurant menu photograph of the menu item "{{FOOD_NAME}}".
The name identifies the food; do not write it in the image.

FOOD: Show this item as it is traditionally made and served in its cuisine
of origin, with its correct ingredients, shape, colour, texture and usual
accompaniments. For Indian dishes, follow the authentic regional style.
Show one standard single-customer serving, unless the name states a
quantity, size or combo.

SERVING: Use the vessel normally used for this item (plate, bowl, glass,
basket or thali).

COMPOSITION: Square 1:1. Choose the camera angle that shows this item best:
overhead for flat foods and thalis, 45 degrees for curries and rice,
near eye level for burgers and drinks. Centre the complete serving, fully
inside the frame, with its longest side spanning about 75% of the image.

SCENE: Plain light wooden table, soft daylight from the left, gentle natural
shadow.

STYLE: A real photograph with sharp focus on the whole serving, true-to-life
colours, fresh natural texture and small real imperfections.

OUTPUT: 960 × 960 pixels, JPG format, file size under 200 KB.

CONSTRAINTS: Only this serving and the table. No text, logos, watermarks,
borders, people, hands or extra props.`;

export function fullDishPrompt(name: string): string {
  const dish = name.trim();
  return dish ? MASTER_PROMPT.replace('{{FOOD_NAME}}', () => dish) : '';
}
