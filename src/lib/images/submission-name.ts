// Reject camera/export identifiers from older clients before processing the photo.
export function dishNameError(name: unknown): string | undefined {
  if (typeof name !== 'string' || !name.trim()) return 'Select an inventory dish or enter a dish name.';
  if (/^(?:file[\s_-]*[a-f0-9]{12,}|(?:img|dsc|pxl)[\s_-]*\d{4,})(?:[\s_.()-].*)?$/iu.test(name.trim())) {
    return 'Choose a dish name instead of a photo filename.';
  }
}
