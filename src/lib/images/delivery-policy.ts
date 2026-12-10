export function menuImageQuality(maxEdge: number): number {
  if (maxEdge <= 128) return 80;
  if (maxEdge <= 480) return 86;
  if (maxEdge <= 960) return 90;
  return 93;
}

export function negotiatePhotoFormat(accept: string): 'avif' | 'webp' | 'jpeg' {
  const accepted = new Map<string, number>();
  for (const entry of accept.toLowerCase().split(',')) {
    const [type, ...parameters] = entry.trim().split(';');
    const quality = parameters.map((parameter) => parameter.trim()).find((parameter) => parameter.startsWith('q='));
    const weight = quality === undefined ? 1 : Number(quality.slice(2));
    accepted.set(type.trim(), Number.isFinite(weight) && weight >= 0 && weight <= 1 ? weight : 0);
  }
  const preferred = ['avif', 'webp', 'jpeg'] as const;
  const explicit = preferred
    .map((format) => ({ format, weight: accepted.get(`image/${format}`) ?? 0 }))
    .filter(({ weight }) => weight > 0)
    .sort((a, b) => b.weight - a.weight);
  return explicit[0]?.format ?? 'jpeg';
}
