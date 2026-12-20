import { useEffect, useRef, useState, type ImgHTMLAttributes } from 'react';
import { loadPreview, publicPreviewPath } from '../lib/client/gallery-preview';

type Props = ImgHTMLAttributes<HTMLImageElement> & { src: string };

export function LibraryImage({ src, ...props }: Props) {
  const path = publicPreviewPath(src);
  if (!path) return <img loading="lazy" decoding="async" {...props} src={src} />;
  return <PublicPreview key={path} {...props} src={path} />;
}

function PublicPreview({ src, ...props }: Props) {
  const ref = useRef<HTMLImageElement>(null);
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let disposed = false;
    let objectUrl: string | undefined;
    const load = async () => {
      try {
        const image = await loadPreview(src);
        if (disposed) return;
        objectUrl = URL.createObjectURL(image);
        setUrl(objectUrl);
      } catch {
        // Keep the alt text visible. Never retry against the master.
      }
    };
    let observer: IntersectionObserver | undefined;
    if (props.loading === 'eager' || !('IntersectionObserver' in window)) {
      void load();
    } else {
      observer = new IntersectionObserver(([entry]) => {
        if (!entry.isIntersecting || disposed) return;
        observer?.disconnect();
        void load();
      }, { rootMargin: '200px' });
      observer.observe(ref.current!);
    }
    return () => {
      disposed = true;
      observer?.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [src, props.loading]);
  return <img decoding="async" {...props} ref={ref} src={url} />;
}
